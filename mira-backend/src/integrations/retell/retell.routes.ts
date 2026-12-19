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
import { serviceDetails, verifyService } from '../../modules/services/service.service.js';
import { logKnowledgeGap, searchBusinessKnowledge } from '../../modules/knowledge/knowledge.service.js';
import { verifyServiceArea } from '../../modules/service-area/service-area.service.js';
import { contextRequired, requirePublication } from '../../modules/configuration/configuration.policy.js';
import { isStaffAction, StaffActions, verifiedContact } from '../../modules/leads/staff-actions.js';
import { confirmed, digest } from '../../modules/appointments/verification.js';
import type { ReportConfirmationFailure } from '../../modules/appointments/prepared-confirmation.js';
import { withdrawTenantSms } from '../../modules/notifications/appointment-notifications.js';
import { recipientResource } from '../../modules/notifications/notification.repository.js';
import { approvedTransferDestination, assertCustomerActionsAllowed, classificationOutcome, effectiveClassification, logClassification, optOutOutcome,
  transferOutcome, transferRoute } from '../../modules/calls/reception-policy.js';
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
  router.post('/get-business-information', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'get_business_information', env, store);
    const { fact } = args;
    if (fact === 'human_transfer' || fact === 'marketing_email') {
      const value = await lock.withBusinessLock(business.id, async () => {
        await assertCurrent(business);
        const call = await db?.callLog.findFirst({ where: { businessId: business.id, retellCallId: context.callId } });
        if (fact === 'human_transfer') return db && call && call.lifecycleRank < 2
          ? transferRoute(db, business, context, { businessId: business.id, callLogId: call.id }, now())
          : { status: 'transfer_unavailable', staff_followup: business.publication?.communications?.staffFollowUp ?? false };
        const classification = db && call ? await effectiveClassification(db, { businessId: business.id, callLogId: call.id }) : null;
        return businessFact(business, fact, classification?.intents.includes('unsolicited_marketing'));
      });
      return res.json(fact === 'human_transfer' ? transferOutcome.parse(value) : value);
    }
    const testedTransfer = !fact && db ? !!await approvedTransferDestination(db, business, context, now()) : false;
    const information = fact ? businessFact(business, fact)
      : await businessInformation(store, business, now, env.AREA_TOKEN_SECRET, !!pricing, env.SMS_ENABLED, testedTransfer, verification?.available);
    if (!fact) await store.callContext(business.id, context, true);
    await assertCurrent(business);
    res.json(information);
  });
  router.post('/get-services', async (req, res) => {
    const { args, business } = await adaptFunction(req, 'get_services', env, store);
    const result = await verifyService(store, business, args.service_query);
    await assertCurrent(business);
    res.json(result);
  });
  router.post('/get-service-details', async (req, res) => {
    const { args, business } = await adaptFunction(req, 'get_service_details', env, store);
    const result = await serviceDetails(store, business, args.service_ids, args.field);
    await assertCurrent(business);
    res.json(result);
  });
  router.post('/search-business-knowledge', async (req, res) => {
    const { args, business } = await adaptFunction(req, 'search_business_knowledge', env, store);
    const result = await searchBusinessKnowledge(store, business, args.question, args.service_ids ?? []);
    await assertCurrent(business);
    res.json(result);
  });
  router.post('/verify-service-area', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'verify_service_area', env, store);
    const { service_ids, ...location } = args;
    const result = await verifyServiceArea(store, business, context, service_ids, location, env.AREA_TOKEN_SECRET, now());
    await assertCurrent(business);
    res.json(result);
  });
  router.post('/log-knowledge-gap', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'log_knowledge_gap', env, store);
    const result = await lock.withBusinessLock(business.id, async assertHeld => {
      await assertCurrent(business);
      assertHeld();
      return logKnowledgeGap(store, business, context, args);
    });
    res.json(result);
  });
  router.post('/get-pricing-requirements', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'get_pricing_requirements', env, store);
    if (!pricing) throw new AppError('PRICING_UNAVAILABLE', 'Pricing is temporarily unavailable.', 503);
    res.json(await pricing.requirements(business, context, args));
  });
  router.post('/calculate-estimate', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'calculate_estimate', env, store);
    if (!pricing) throw new AppError('PRICING_UNAVAILABLE', 'Pricing is temporarily unavailable.', 503);
    res.json(await pricing.estimate(business, context, args));
  });
  function appointment<Name extends keyof typeof appointmentTools>(name: Name, run: (session:AppointmentWorkflow,
    args:z.output<(typeof appointmentTools)[Name]>,business:Business,context:CallContext,callLogId:string)=>Promise<Outcome>) {
    router.post('/'+name.replaceAll('_','-'), async(req:Request,res:Response)=>{
      const {args,business,context}=await adaptFunction(req,name,env,store);
      if (!db || !verification) throw new AppError('APPOINTMENTS_UNAVAILABLE','Appointment management is temporarily unavailable.',503);
      const result=await appointmentResult(()=>lock.withBusinessLock(business.id,async(assertBusiness,calendarLock)=>{
        const [current, call] = await Promise.all([
          store.business(business.id),
          db.callLog.findFirst({ where: { businessId: business.id, retellCallId: context.callId }, select: { id: true, lifecycleRank: true } }),
        ]);
        if (!current || !call) throw contextRequired();
        if (name !== 'get_action_status' && (current.publication?.versionId !== context.configurationVersionId
          || current.publication?.revision !== context.publicationRevision)) throw contextRequired();
        if (call.lifecycleRank>=2 && name!=='get_action_status') return {status:'stale_action'} as const;
        const reportConfirmationFailure = confirmationDiagnostics(name, res);
        const staff = new StaffActions(db, store, current, context, call.id, now, assertBusiness, env.SMS_ENABLED, reportConfirmationFailure);
        if (name === 'get_action_status') {
          const action = await staff.find((args as z.output<typeof appointmentTools.get_action_status>).action_token);
          if (action) return staff.view(action);
        }
        if (name === 'prepare_action') {
          const prepared = args as z.output<typeof appointmentTools.prepare_action>;
          if (prepared.action === 'WITHDRAW' && prepared.action_token) {
            const action = await staff.find(prepared.action_token);
            if (action) return staff.withdraw(action);
          }
          if (isStaffAction(prepared.action)) {
            await assertCustomerActionsAllowed(db, { businessId: business.id, callLogId: call.id });
            return staff.prepare({ ...prepared, action: prepared.action });
          }
        }
        if (['check_availability', 'prepare_action', 'create_appointment', 'reschedule_appointment', 'cancel_appointment',
          'start_appointment_verification'].includes(name)
          && !(name === 'prepare_action' && (args as z.output<typeof appointmentTools.prepare_action>).action === 'WITHDRAW')) {
          await assertCustomerActionsAllowed(db, { businessId: business.id, callLogId: call.id });
        }
        const invoke=(assertHeld:()=>void)=>run(new AppointmentWorkflow(db!,store,calendar,appointments,current,context,call.id,
          now,assertHeld,env.AREA_TOKEN_SECRET,env.SMS_ENABLED ? env.TWILIO_PHONE_NUMBER : undefined,reportConfirmationFailure),args,current,context,call.id);
        return current.calendarId && ['create_appointment','reschedule_appointment','cancel_appointment','get_action_status'].includes(name)
          ? calendarLock(current.calendarId,invoke) : invoke(assertBusiness);
      }));
      res.json(result);
    });
  }
  appointment('check_availability',(s,args)=>s.search(args));
  appointment('prepare_action',(s,args)=>s.prepare(args));
  appointment('create_appointment',(s,args)=>s.execute(args.action_token,'CREATE_APPOINTMENT'));
  appointment('reschedule_appointment',(s,args)=>s.execute(args.action_token,'RESCHEDULE_APPOINTMENT'));
  appointment('cancel_appointment',(s,args)=>s.execute(args.action_token,'CANCEL_APPOINTMENT'));
  appointment('get_action_status',(s,args)=>s.status(args.action_token));
  appointment('lookup_appointment',(s,args)=>s.lookup(args.authorization,args.after));
  appointment('start_appointment_verification',(_s,args,b,c,id)=>verification!.start(b.id,id,args.phone,c));
  appointment('verify_appointment_customer',(_s,args,b,_c,id)=>verification!.verify(b.id,id,args.challenge_id));
  for (const [name, kind] of [['create_lead', 'CREATE_LEAD'], ['request_crew_followup', 'REQUEST_STAFF_FOLLOWUP']] as const) {
    router.post('/' + name.replaceAll('_', '-'), async (req, res) => {
      const { args, context, business } = await adaptFunction(req, name, env, store);
      if (!db) throw new AppError('STAFF_ACTIONS_UNAVAILABLE', 'This action is temporarily unavailable.', 503);
      const result = await appointmentResult(() => lock.withBusinessLock(business.id, async assertHeld => {
        await assertCurrent(business);
        const call = await db.callLog.findFirst({ where: { businessId: business.id, retellCallId: context.callId } });
        if (!call || call.lifecycleRank >= 2) return { status: 'stale_action' };
        await assertCustomerActionsAllowed(db, { businessId: business.id, callLogId: call.id });
        return new StaffActions(db, store, business, context, call.id, now, assertHeld, env.SMS_ENABLED,
          confirmationDiagnostics(name, res)).execute(args.action_token, kind);
      }));
      res.json(result);
    });
  }
  router.post('/log-call-classification', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'log_call_classification', env, store);
    if (!db) throw new AppError('CALL_CLASSIFICATION_UNAVAILABLE', 'Call classification is temporarily unavailable.', 503);
    const result = await lock.withBusinessLock(business.id, async assertHeld => {
      await assertCurrent(business);
      const call = await db.callLog.findFirst({ where: { businessId: business.id, retellCallId: context.callId } });
      if (!call || call.lifecycleRank >= 2) return { status: 'stale_action' };
      return logClassification(db, business, context, { businessId: business.id, callLogId: call.id }, args, assertHeld);
    });
    res.json(classificationOutcome.parse(result));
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
