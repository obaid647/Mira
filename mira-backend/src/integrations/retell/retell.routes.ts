import { Router } from 'express';
import type { Env } from '../../config/env.js';
import type { BookingLock, Store } from '../../types/domain.js';
import type { AvailabilityService } from '../../modules/appointments/availability.service.js';
import type { AppointmentService } from '../../modules/appointments/appointment.service.js';
import { authenticate } from '../../middleware/auth.js';
import { adaptFunction } from './retell.adapter.js';
import { businessInformation } from '../../modules/businesses/business.service.js';
import { verifyService } from '../../modules/services/service.service.js';
import { createLead } from '../../modules/leads/lead.service.js';
import { retellArguments } from './retell.schemas.js';

export function retellRoutes(env: Env, store: Store, availability: AvailabilityService, appointments: AppointmentService, lock: BookingLock, now: () => Date) {
  const router = Router();
  router.use(authenticate(env, store));
  router.post('/get-business-information', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'get_business_information', env, store);
    retellArguments.get_business_information.parse(args);
    const information = await businessInformation(store, business, now);
    await store.callContext(business.id, context, true);
    res.json(information);
  });
  router.post('/get-services', async (req, res) => {
    const { args, business } = await adaptFunction(req, 'get_services', env, store);
    res.json(await verifyService(store, business, retellArguments.get_services.parse(args).service_query));
  });
  router.post('/check-availability', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'check_availability', env, store);
    res.json(await availability.check({ ...retellArguments.check_availability.parse(args), business_id: business.id }, context.configurationVersionId));
  });
  router.post('/create-appointment', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'create_appointment', env, store);
    res.json(await appointments.create({ ...retellArguments.create_appointment.parse(args), business_id: business.id }, context));
  });
  router.post('/create-lead', async (req, res) => {
    const { args, context, business } = await adaptFunction(req, 'create_lead', env, store);
    const input = retellArguments.create_lead.parse(args);
    const result = await lock.withBusinessLock(business.id, async assertHeld => {
      assertHeld();
      return createLead(store, { ...input, business_id: business.id }, context);
    });
    res.json(result);
  });
  return router;
}
