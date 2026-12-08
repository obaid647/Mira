import { Router } from 'express';
import type { Env } from '../../config/env.js';
import type { BookingLock, Business, Store } from '../../types/domain.js';
import type { Calendar } from '../google-calendar/calendar.types.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { Request, Response } from 'express';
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
import { createLead } from '../../modules/leads/lead.service.js';
import type { PricingService } from '../../modules/pricing/pricing.service.js';
import { AppError } from '../../utils/errors.js';

export function retellRoutes(env: Env, store: Store, calendar: Calendar, appointments: AppointmentService,
  lock: BookingLock, now: () => Date, pricing?: PricingService, db?: PrismaClient, verification?: AppointmentVerification) {
  const router = Router();
  router.use(authenticate(env, store));
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  const assertCurrent = async (business: Business) => {
    const { versionId, revision } = requirePublication(business);
    if (!await store.publicationIsCurrent(business.id, versionId, revision)) throw contextRequired();
  };
  router.post('/get-business-information', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'get_business_information', env, store);
    const { fact } = args;
    const information = fact ? businessFact(business, fact) : await businessInformation(store, business, now, env.AREA_TOKEN_SECRET, !!pricing);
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
        const current=await store.business(business.id);
        if (!current) throw contextRequired();
        if (name!=='get_action_status') await assertCurrent(business);
        const call=await db.callLog.findFirst({where:{businessId:business.id,retellCallId:context.callId}});
        if (!call) throw contextRequired();
        if (call.lifecycleRank>=2 && name!=='get_action_status') return {status:'stale_action'} as const;
        const invoke=(assertHeld:()=>void)=>run(new AppointmentWorkflow(db!,store,calendar,appointments,current,context,call.id,
          now,assertHeld,env.AREA_TOKEN_SECRET,env.SMS_ENABLED),args,current,context,call.id);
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
  appointment('verify_appointment_customer',(_s,args,b,c,id)=>verification!.verify(b.id,id,c.callId,args.challenge_id));
  router.post('/create-lead', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'create_lead', env, store);
    const result = await lock.withBusinessLock(business.id, async assertHeld => {
      assertHeld();
      return createLead(store, { ...args, business_id: business.id }, context);
    });
    res.json(result);
  });
  return router;
}
