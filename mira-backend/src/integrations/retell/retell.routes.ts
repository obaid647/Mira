import { Router } from 'express';
import type { Env } from '../../config/env.js';
import type { BookingLock, Business, Store } from '../../types/domain.js';
import type { Calendar } from '../google-calendar/calendar.types.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { Request, Response } from 'express';
import type { Logger } from 'pino';
import { AppointmentWorkflow, appointmentResult } from '../../modules/appointments/appointment.workflow.js';
import type { AppointmentVerification } from '../../modules/appointments/verification.js';
import { appointmentTools, type Outcome } from '../../modules/appointments/workflow.schema.js';
import type { z } from 'zod';
import type { CallContext } from '../../types/domain.js';
import type { AppointmentService } from '../../modules/appointments/appointment.service.js';
import { authenticate } from '../../middleware/auth.js';
import { adaptFunction } from './retell.adapter.js';
import { businessFact, businessInformation } from '../../modules/businesses/business.service.js';
import { resolveServiceRequest } from '../../modules/services/service-request.js';
import { resolveServiceOutcome } from '../../modules/services/service-request.schema.js';
import { logKnowledgeGap, searchBusinessKnowledge, type KnowledgeGap } from '../../modules/knowledge/knowledge.service.js';
import { contextRequired, requirePublication } from '../../modules/configuration/configuration.policy.js';
import { isStaffAction, StaffActions, verifiedContact } from '../../modules/leads/staff-actions.js';
import { confirmed, digest } from '../../modules/appointments/verification.js';
import type { ReportConfirmationFailure } from '../../modules/appointments/prepared-confirmation.js';
import { withdrawTenantSms } from '../../modules/notifications/appointment-notifications.js';
import { recipientResource } from '../../modules/notifications/notification.repository.js';
import { approvedTransferDestination, assertCustomerActionsAllowed, callPolicyOutcome, effectiveClassification, logClassification, optOutOutcome,
  recordRoutineIntents, transferRoute } from '../../modules/calls/reception-policy.js';
import type { PricingService } from '../../modules/pricing/pricing.service.js';
import { AppError } from '../../utils/errors.js';

export function retellRoutes(env: Env, store: Store, calendar: Calendar, appointments: AppointmentService,
  lock: BookingLock, now: () => Date, logger: Logger, pricing?: PricingService, db?: PrismaClient, verification?: AppointmentVerification) {
  const router = Router();
  router.use(authenticate(env, store));
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  const confirmationDiagnostics = (tool: string, res: Response): ReportConfirmationFailure => reason => {
    logger.info({ requestId: res.locals.requestId, tool, reason }, 'Prepared action confirmation failed');
  };
  const assertCurrent = async (business: Business) => {
    const { versionId, revision } = requirePublication(business);
    if (!await store.publicationIsCurrent(business.id, versionId, revision)) throw contextRequired();
  };
  async function recordGaps(business: Business, context: CallContext, gaps: KnowledgeGap[], res: Response) {
    if (!gaps.length) return assertCurrent(business);
    await lock.withBusinessLock(business.id, async assertHeld => {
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
  }

  router.post('/get-business-information', async (req, res) => {
    const { args: { fact }, context, business } = await adaptFunction(req, 'get_business_information', env, store);
    if (fact === 'marketing_email') {
      const value = await lock.withBusinessLock(business.id, async () => {
        await assertCurrent(business);
        const call = await db?.callLog.findFirst({ where: { businessId: business.id, retellCallId: context.callId } });
        const classification = db && call && call.lifecycleRank < 2
          ? await effectiveClassification(db, { businessId: business.id, callLogId: call.id }) : null;
        return businessFact(business, fact, classification?.intents.includes('unsolicited_marketing'));
      });
      return res.json(value);
    }
    if (fact) {
      const result = businessFact(business, fact);
      await recordGaps(business, context, result.status === 'missing'
        ? [{ reason: 'missing', question_summary: `What is the approved ${fact.replaceAll('_', ' ')}?` }] : [], res);
      return res.json(result);
    }
    const testedTransfer = db ? !!await approvedTransferDestination(db, business, context, now()) : false;
    const information = await businessInformation(store, business, now, env.AREA_TOKEN_SECRET,
      !!pricing, env.SMS_ENABLED, testedTransfer, verification?.available);
    await store.callContext(business.id, context, true);
    await assertCurrent(business);
    res.json(information);
  });

  router.post('/resolve-service-request', async (req, res) => {
    const { args, business, context } = await adaptFunction(req, 'resolve_service_request', env, store);
    const version = requirePublication(business);
    const result = args.purpose === 'estimate' && pricing
      ? await pricing.resolveEstimateRequest(business, context, args)
      : resolveServiceRequest(business, context, args, await store.services(business.id, version.versionId), env.AREA_TOKEN_SECRET, now()).result;
    const gaps: KnowledgeGap[] = [];
    if (result.status === 'unavailable') gaps.push({ reason: 'unavailable', question_summary: args.service_query ?? '' });
    for (const request of result.unresolved) {
      if (request.reason !== 'ambiguous') gaps.push({ reason: 'unsupported', question_summary: request.query });
    }
    for (const detail of result.details?.results ?? []) {
      if (detail.facts.some(fact => fact.value === null)) {
        gaps.push({ reason: 'missing', service_id: detail.service_id,
          question_summary: `What are the approved service ${args.detail_field === 'all' ? 'details' : args.detail_field}?` });
      }
    }
    await recordGaps(business, context, gaps, res);
    res.json(resolveServiceOutcome.parse(args.purpose === 'estimate' && !pricing
      ? { ...result, pricing: { success: true, is_sample_data: business.isSampleData, configuration_version_id: version.versionId,
        publication_revision: version.revision, status: 'configuration_unavailable', reason: 'pricing_configuration_unavailable' } }
      : result));
  });

  router.post('/search-business-knowledge', async (req, res) => {
    const { args, business, context } = await adaptFunction(req, 'search_business_knowledge', env, store);
    const result = await searchBusinessKnowledge(store, business, args.question, args.service_ids ?? []);
    const gaps: KnowledgeGap[] = [];
    if (result.status === 'unavailable') {
      for (const id of args.service_ids ?? [undefined]) gaps.push({ reason: 'unavailable', service_id: id, question_summary: args.question });
    }
    for (const answer of result.results) {
      if (answer.status !== 'verified') gaps.push({ reason: answer.status, service_id: answer.service_id ?? undefined, question_summary: args.question });
    }
    await recordGaps(business, context, gaps, res);
    res.json(result);
  });
  router.post('/calculate-estimate', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'calculate_estimate', env, store);
    if (!pricing) throw new AppError('PRICING_UNAVAILABLE', 'Pricing is temporarily unavailable.', 503);
    res.json(await pricing.estimate(business, context, args));
  });
  function appointment<Name extends keyof typeof appointmentTools>(name: Name, run: (
    services: {
      workflow: (guard?: () => void) => AppointmentWorkflow;
      staff: StaffActions;
      verify: AppointmentVerification;
      binding: { businessId: string; callLogId: string };
      context: CallContext;
      assertHeld: () => void;
      withCalendar: (execute: (guard: () => void) => Promise<Outcome>) => Promise<Outcome>;
    },
    args: z.output<(typeof appointmentTools)[Name]>, database: PrismaClient,
  ) => Promise<Outcome>) {
    router.post('/' + name.replaceAll('_', '-'), async (req: Request, res: Response) => {
      const { args, business, context } = await adaptFunction(req, name, env, store);
      if (!db || !verification) throw new AppError('APPOINTMENTS_UNAVAILABLE', 'Appointment management is temporarily unavailable.', 503);
      const result = await appointmentResult(() => lock.withBusinessLock(business.id, async (assertHeld, calendarLock) => {
        const [current, call] = await Promise.all([
          store.business(business.id),
          db.callLog.findFirst({ where: { businessId: business.id, retellCallId: context.callId }, select: { id: true, lifecycleRank: true } }),
        ]);
        if (!current || !call) throw contextRequired();
        if (name !== 'get_action_status') {
          if (current.publication?.versionId !== context.configurationVersionId
            || current.publication?.revision !== context.publicationRevision) throw contextRequired();
          if (call.lifecycleRank >= 2) return { status: 'stale_action' };
        }
        const diagnostics = confirmationDiagnostics(name, res);
        const workflow = (guard = assertHeld) => new AppointmentWorkflow(db, store, calendar, appointments, current, context, call.id,
          now, guard, env.AREA_TOKEN_SECRET, env.SMS_ENABLED ? env.TWILIO_PHONE_NUMBER : undefined, diagnostics);
        return run({
          workflow, staff: new StaffActions(db, store, current, context, call.id, now, assertHeld, env.SMS_ENABLED, diagnostics),
          verify: verification, binding: { businessId: current.id, callLogId: call.id }, context, assertHeld,
          withCalendar: execute => current.calendarId ? calendarLock(current.calendarId, execute) : execute(assertHeld),
        }, args, db);
      }));
      res.json(result);
    });
  }

  appointment('check_availability', async ({ workflow, binding }, args, database) => {
    await assertCustomerActionsAllowed(database, binding);
    return workflow().search(args);
  });
  appointment('access_appointments', async ({ verify, workflow, binding, context }, args, database) => {
    if (args.phone !== undefined) {
      await assertCustomerActionsAllowed(database, binding);
      return verify.start(binding.businessId, binding.callLogId, args.phone, context);
    }
    if (args.challenge_id) {
      const result = await verify.verify(binding.businessId, binding.callLogId, args.challenge_id);
      return result.status === 'verified' && args.include_appointments ? workflow().lookup(result.authorization) : result;
    }
    return workflow().lookup(args.authorization!, args.after);
  });
  appointment('prepare_action', async ({ workflow, staff, binding, assertHeld }, args, database) => {
    const { routine_intents, ...proposal } = args;
    if (proposal.action === 'WITHDRAW') {
      const action = proposal.action_token && await staff.find(proposal.action_token);
      return action ? staff.withdraw(action) : workflow().prepare(proposal);
    }
    await assertCustomerActionsAllowed(database, binding);
    if (routine_intents) await recordRoutineIntents(database, binding, proposal.request_id, routine_intents, assertHeld);
    return isStaffAction(proposal.action)
      ? staff.prepare({ ...proposal, action: proposal.action }) : workflow().prepare(proposal);
  });
  appointment('commit_action', async ({ workflow, staff, binding, withCalendar }, args, database) => {
    await assertCustomerActionsAllowed(database, binding);
    const action = await database.appointmentAction.findFirst({
      where: { ...binding, id: args.action_token }, select: { kind: true },
    });
    if (!action) return { status: 'stale_action' };
    const { kind } = action;
    return isStaffAction(kind)
      ? staff.execute(args.action_token, kind)
      : withCalendar(guard => workflow(guard).execute(args.action_token, kind));
  });
  appointment('get_action_status', async ({ workflow, staff, withCalendar }, args) => {
    const action = await staff.find(args.action_token);
    return action ? staff.view(action) : withCalendar(guard => workflow(guard).status(args.action_token));
  });

  router.post('/handle-call-policy', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'handle_call_policy', env, store);
    if (!db) throw new AppError('CALL_CLASSIFICATION_UNAVAILABLE', 'Call policy is temporarily unavailable.', 503);
    const result = await lock.withBusinessLock(business.id, async assertHeld => {
      await assertCurrent(business);
      const call = await db.callLog.findFirst({ where: { businessId: business.id, retellCallId: context.callId } });
      if (!call || call.lifecycleRank >= 2) return { status: 'stale_action' };
      const binding = { businessId: business.id, callLogId: call.id };
      const decision = await logClassification(db, business, context, binding, args, assertHeld);
      if (decision.status === 'classified' && args.intents.includes('human_assistance') && !args.intents.includes('safety_concern')) {
        return transferRoute(db, business, context, binding, args.request_id, now());
      }
      return decision;
    });
    res.json(callPolicyOutcome.parse(result));
  });
  router.post('/record-sms-opt-out', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'record_sms_opt_out', env, store);
    if (!db) throw new AppError('SMS_PREFERENCES_UNAVAILABLE', 'SMS preferences are temporarily unavailable.', 503);
    const result = await lock.withBusinessLock(business.id, async (assertHeld, withRelatedLock) => {
      const owner = await db.callLog.findUnique({ where: { retellCallId: context.callId } });
      if (owner && owner.businessId !== business.id) throw contextRequired();
      const grant = owner && args.authorization ? await verifiedContact(db, business.id, owner.id, now(), args.authorization) : null;
      const recipient = grant?.customer?.phoneNumber ?? (context.inboundPhone ? context.callerNumber : undefined);
      if (!recipient || (args.authorization && !grant)) return { status: 'verification_required' };
      const purpose = { all: 'all texts', appointment_updates: 'appointment update texts', reminders: 'appointment reminder texts' }[args.purpose];
      const question = `Would you like ${business.name} to stop sending ${purpose} to the number ending in ${recipient.slice(-4)}?`;
      const turns = context.turns;
      if (!turns || turns.length < 2 || !confirmed(turns, question, turns.length - 2, digest(turns.slice(0, -2)))) {
        return { status: 'confirmation_required', question };
      }
      const save = () => db.$transaction(tx => {
        assertHeld();
        return withdrawTenantSms(tx, business.id, recipient, args.purpose, digest([context.callId, args.purpose, turns]), now());
      });
      if (env.TWILIO_PHONE_NUMBER) await withRelatedLock(recipientResource(env.TWILIO_PHONE_NUMBER, recipient), async guard => {
        guard();
        await save();
      });
      else await save();
      return { status: 'opted_out', purpose: args.purpose };
    });
    res.json(optOutOutcome.parse(result));
  });
  return router;
}
