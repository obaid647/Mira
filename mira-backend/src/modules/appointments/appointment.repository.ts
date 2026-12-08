import { z } from 'zod';
import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import type { Attempt, CallContext, Interval } from '../../types/domain.js';
import { frozenPayload } from './workflow.schema.js';
import { bookingSchema } from './appointment.schema.js';
import { upsertCustomer } from '../customers/customer.repository.js';
import { ensureCall } from '../calls/call.repository.js';
import { bookingSms } from '../notifications/booking-sms.js';
type Row = Awaited<ReturnType<PrismaClient['bookingAttempt']['findUnique']>>;
function decode(row: Row): Attempt | null { return row ? { ...row, snapshot: bookingSchema.extend({service_address: bookingSchema.shape.service_address.or(z.literal('')), calendar_location: z.string().max(1024).optional()}).parse(row.snapshot) } : null; }
export class AppointmentRepository {
  constructor(private db: PrismaClient) {}
  async attempt(bookingRequestId: string, businessId: string) { return decode(await this.db.bookingAttempt.findUnique({ where: { businessId_bookingRequestId: { businessId, bookingRequestId } } })); }
  async callBookingAttempts(businessId: string, retellCallId: string) {
    return (await this.db.bookingAttempt.findMany({ where: { businessId, retellCallId } })).map(row => decode(row)!);
  }
  async appointment(bookingRequestId: string, businessId: string) { return this.db.appointment.findUnique({ where: { bookingRequestId_businessId: { bookingRequestId, businessId } } }); }
  async prepare(a: Omit<Attempt, 'customerId' | 'state' | 'failureCode'>, context?: CallContext): Promise<Attempt> {
    const row = await this.db.$transaction(async tx => {
      const customer = await upsertCustomer(tx, a.businessId, a.snapshot.customer_name, a.snapshot.customer_phone);
      if (context) await ensureCall(tx, a.businessId, context, customer.id);
      return tx.bookingAttempt.create({ data: { ...a, customerId: customer.id, snapshot: a.snapshot as unknown as Prisma.InputJsonValue } });
    });
    return decode(row)!;
  }
  async mark(bookingRequestId: string, businessId: string, state: Attempt['state'], failureCode?: string) {
    await this.db.bookingAttempt.update({ where: { businessId_bookingRequestId: { businessId, bookingRequestId } }, data: { state, failureCode: failureCode ?? null } });
  }
  async confirm(a: Attempt, queueSms = false, providerETag?: string) {
    return this.db.$transaction(async tx => {
      const existing = await tx.appointment.findUnique({ where: { bookingRequestId_businessId: { bookingRequestId: a.bookingRequestId, businessId: a.businessId } } });
      if (existing) return existing;
      const action = await tx.appointmentAction.findFirst({where:{businessId:a.businessId,id:a.bookingRequestId,kind:'CREATE_APPOINTMENT',state:{in:['EXECUTING','UNCERTAIN','REVIEW']}}});
      const payload = action ? frozenPayload.parse(action.payload) : null;
      const appointment = await tx.appointment.create({ data: {
        businessId: a.businessId, customerId: a.customerId, serviceId: a.serviceId,
        startTime: a.startTime, endTime: a.endTime, serviceAddress: a.snapshot.service_address || null,
        reservedStart:a.reservedStart,reservedEnd:a.reservedEnd,providerETag,
        typeId:payload?.typeId,typeName:payload?.typeName,
        problemDescription: a.snapshot.problem_description, googleCalendarEventId: a.eventId,
        bookingRequestId: a.bookingRequestId, retellCallId: a.retellCallId,
      } });
      if (action && payload) {
        await tx.appointmentServiceItem.createMany({data:payload.services.map(s=>({appointmentId:appointment.id,businessId:a.businessId,serviceId:s.id,name:s.name}))});
        const outcome = {status:'confirmed',appointment_id:appointment.id,revision:1};
        await tx.appointmentAction.update({where:{id:action.id},data:{state:'COMPLETED',appointmentId:appointment.id,outcome}});
        await tx.appointmentChange.create({data:{businessId:a.businessId,appointmentId:appointment.id,actionId:action.id,revision:1,
          after:{status:appointment.status,start:a.startTime.toISOString(),end:a.endTime.toISOString()},providerOutcome:'confirmed'}});
      }
      await tx.bookingAttempt.update({ where: { businessId_bookingRequestId: { bookingRequestId: a.bookingRequestId, businessId: a.businessId } }, data: { state: 'CONFIRMED', failureCode: null } });
      if (a.retellCallId) await tx.callLog.updateMany({ where: { businessId: a.businessId, retellCallId: a.retellCallId }, data: { customerId: a.customerId, appointmentId: appointment.id } });
      if (queueSms && a.snapshot.sms_consent === true) {
        const business = await tx.business.findUniqueOrThrow({ where: { id: a.businessId } });
        const service = await tx.service.findUniqueOrThrow({ where: { id_businessId: { id: a.serviceId, businessId: a.businessId } } });
        await tx.smsNotification.create({ data: {
          appointmentId: appointment.id, businessId: a.businessId, eventKey: 'booking-confirmation',
          recipient: a.snapshot.customer_phone, body: bookingSms(business, payload?.typeName ?? service.name, appointment.startTime), retellCallId: a.retellCallId,
        } });
      }
      return appointment;
    });
  }
  async reservations(businessId: string, calendarId: string, range: Interval, excludeRequestId?: string) {
    const interval = { reservedStart:{lt:range.end},reservedEnd:{gt:range.start} };
    const exclude = excludeRequestId ? {bookingRequestId:{not:excludeRequestId}} : {};
    const select = {reservedStart:true,reservedEnd:true} as const;
    const [attempts, appointments, moves] = await Promise.all([
      this.db.bookingAttempt.findMany({where:{businessId,calendarId,state:{in:['PREPARED','INSERTING']},...interval,...exclude},select}),
      this.db.appointment.findMany({where:{businessId,status:'CONFIRMED',attempt:{calendarId},...interval,...exclude},select}),
      this.db.appointmentAction.findMany({where:{businessId,kind:'RESCHEDULE_APPOINTMENT',state:{in:['EXECUTING','UNCERTAIN','REVIEW']},
        slot:{calendarId},...interval},select}),
    ]);
    return [...attempts,...appointments,...moves].flatMap(r=>r.reservedStart && r.reservedEnd ? [{start:r.reservedStart,end:r.reservedEnd}] : []);
  }
  async unresolved(businessId: string) { return (await this.db.bookingAttempt.findMany({ where: { businessId, state: { in: ['PREPARED', 'INSERTING'] } }, orderBy: { createdAt: 'asc' } })).map(a => decode(a)!); }
}
