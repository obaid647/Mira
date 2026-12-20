import { Router } from 'express';
import type { Env } from '../../config/env.js';
import type { BookingLock, Business, Store } from '../../types/domain.js';
import type { Calendar } from '../google-calendar/calendar.types.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { Request, Response } from 'express';
import type { Logger } from 'pino';
import type { z } from 'zod';
import type { CallContext } from '../../types/domain.js';
import type { AppointmentService } from '../../modules/appointments/appointment.service.js';
import type { AppointmentVerification } from '../../modules/appointments/verification.js';
import type { PricingService } from '../../modules/pricing/pricing.service.js';
import { AppointmentWorkflow, appointmentResult } from '../../modules/appointments/appointment.workflow.js';
import { appointmentTools, type Outcome } from '../../modules/appointments/workflow.schema.js';
import { authenticate } from '../../middleware/auth.js';
import { adaptFunction } from './retell.adapter.js';
import { businessDetails, businessInformation } from '../../modules/businesses/business.service.js';
import { logKnowledgeGap } from '../../modules/knowledge/knowledge.service.js';
import { contextRequired, requirePublication } from '../../modules/configuration/configuration.policy.js';
import { createLead } from '../../modules/leads/lead.service.js';
import { AppError } from '../../utils/errors.js';
import { directWriteTools } from './retell.schemas.js';

export function retellRoutes(env: Env, store: Store, calendar: Calendar, appointments: AppointmentService,
  lock: BookingLock, now: () => Date, logger: Logger, pricing?: PricingService, db?: PrismaClient, verification?: AppointmentVerification) {
  const router = Router();
  router.use(authenticate(env, store));
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  const assertCurrent = async (business: Business) => {
    const { versionId, revision } = requirePublication(business);
    if (!await store.publicationIsCurrent(business.id, versionId, revision)) throw contextRequired();
  };

  router.post('/get-business-information', async (req, res) => {
    const { args, business, context } = await adaptFunction(req, 'get_business_information', env, store);
    if (!Object.keys(args).length) {
      const information = await businessInformation(store, business, now, env.AREA_TOKEN_SECRET, !!pricing, verification?.available);
      await store.callContext(business.id, context, true);
      await assertCurrent(business);
      return res.json(information);
    }
    const { result, gaps } = await businessDetails(store, business, args, now(), !!pricing, !!env.AREA_TOKEN_SECRET);
    if (gaps.length) await lock.withBusinessLock(business.id, async assertHeld => {
      await assertCurrent(business);
      for (const gap of gaps) {
        assertHeld();
        try {
          await logKnowledgeGap(store, business, context, gap);
        } catch {
          logger.warn({ requestId: res.locals.requestId, reason: gap.reason }, 'Knowledge gap could not be recorded');
        }
      }
    });
    else await assertCurrent(business);
    res.json(result);
  });

  router.post('/calculate-estimate', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'calculate_estimate', env, store);
    if (!pricing) throw new AppError('PRICING_UNAVAILABLE', 'Pricing is temporarily unavailable.', 503);
    res.json(await pricing.estimate(business, context, args));
  });

  function appointment<Name extends keyof typeof appointmentTools>(name: Name, run: (
    session: {
      workflow: (guard?: () => void) => AppointmentWorkflow;
      business: Business; callLogId: string; context: CallContext; allowNew: boolean; assertHeld: () => void;
      withCalendar: (execute: (guard: () => void) => Promise<Outcome>) => Promise<Outcome>;
    },
    args: z.output<(typeof appointmentTools)[Name]>, database: PrismaClient, verify: AppointmentVerification,
  ) => Promise<Outcome>) {
    router.post('/' + name.replaceAll('_', '-'), async (req: Request, res: Response) => {
      const { args, business, context } = await adaptFunction(req, name, env, store);
      if (!db || !verification) throw new AppError('APPOINTMENTS_UNAVAILABLE', 'This capability is temporarily unavailable.', 503);
      const result = await appointmentResult(() => lock.withBusinessLock(business.id, async (assertHeld, calendarLock) => {
        const [current, call] = await Promise.all([
          store.business(business.id),
          db.callLog.findFirst({ where: { businessId: business.id, retellCallId: context.callId } }),
        ]);
        if (!current || !current.publication || !call || current.retellAgentId !== context.agentId) throw contextRequired();
        const allowNew = !!call.businessInformationRetrievedAt && call.lifecycleRank < 2
          && context.configurationVersionId === current.publication.versionId && context.publicationRevision === current.publication.revision
          && call.configurationVersionId === current.publication.versionId && call.publicationRevision === current.publication.revision;
        if (!allowNew && !directWriteTools.has(name)) throw contextRequired();
        const workflow = (guard = assertHeld) => new AppointmentWorkflow(db, store, calendar, appointments, current, context, call.id,
          now, guard, env.AREA_TOKEN_SECRET);
        return run({
          workflow, business: current, callLogId: call.id, context, assertHeld, allowNew,
          withCalendar: execute => current.calendarId ? calendarLock(current.calendarId, execute) : execute(assertHeld),
        }, args, db, verification);
      }));
      if (result.status === 'confirmation_required') {
        logger.info({ requestId: res.locals.requestId, tool: name }, 'SMS verification consent required');
      }
      res.json(result);
    });
  }

  appointment('check_availability', ({ workflow }, args) => workflow().search(args));
  appointment('access_appointments', async ({ workflow, business, callLogId, context }, args, _db, verify) => {
    if (args.phone) return verify.start(business.id, callLogId, args.phone, context);
    if (args.challenge_id) {
      const result = await verify.verify(business.id, callLogId, args.challenge_id);
      return result.status === 'verified' ? workflow().lookup(result.authorization) : result;
    }
    return workflow().lookup(args.authorization!, args.after);
  });
  appointment('create_appointment', ({ workflow, withCalendar, allowNew }, args) =>
    withCalendar(guard => workflow(guard).write({ ...args, kind: 'CREATE_APPOINTMENT' }, allowNew)));
  appointment('reschedule_appointment', ({ workflow, withCalendar, allowNew }, args) =>
    withCalendar(guard => workflow(guard).write({ ...args, kind: 'RESCHEDULE_APPOINTMENT' }, allowNew)));
  appointment('cancel_appointment', ({ workflow, withCalendar, allowNew }, args) =>
    withCalendar(guard => workflow(guard).write({ ...args, kind: 'CANCEL_APPOINTMENT' }, allowNew)));
  appointment('create_lead', ({ business, callLogId, context, assertHeld, allowNew }, args, database) =>
    createLead(database, store, business, context, callLogId, args, now(), assertHeld, allowNew));
  return router;
}
