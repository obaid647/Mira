import { parseEnv } from '../src/config/env.js';
import { createDatabase } from '../src/config/database.js';
import { createStore } from '../src/config/store.js';
import { GoogleCalendar } from '../src/integrations/google-calendar/calendar.service.js';
import { DatabaseCalendarCredentials } from '../src/integrations/google-calendar/credentials.js';
import { PostgresBookingLock } from '../src/modules/appointments/booking-lock.js';
import { AppointmentWorkflow } from '../src/modules/appointments/appointment.workflow.js';
import { AppointmentService } from '../src/modules/appointments/appointment.service.js';
import { AppError } from '../src/utils/errors.js';
import { SmsDispatcher } from '../src/modules/notifications/notification.service.js';
import { NotificationRepository } from '../src/modules/notifications/notification.repository.js';
import { TwilioSmsSender } from '../src/integrations/twilio/sms.service.js';
import { createLogger } from '../src/utils/logger.js';
import { businessArgument } from './business-argument.js';
const businessId = businessArgument();
const env = parseEnv(process.env), db = createDatabase(env), store = createStore(db.prisma);
const notifications = env.SMS_ENABLED ? new SmsDispatcher(new NotificationRepository(db.prisma), new TwilioSmsSender(env), createLogger(env.LOG_LEVEL)) : undefined;
const calendar=new GoogleCalendar(new DatabaseCalendarCredentials(env,db.prisma),env.CALENDAR_TIMEOUT_MS);
const lock=new PostgresBookingLock(db.lockPool,env.BOOKING_LOCK_WAIT_MS);
const service=new AppointmentService(store,calendar,lock,()=>new Date(),notifications);
try {
  const actions=await db.prisma.appointmentAction.findMany({where:{businessId,state:{in:['EXECUTING','UNCERTAIN','REVIEW']}},include:{call:true}});
  for (const action of actions) {
    try {
      const result=await lock.withBusinessLock(businessId,async(_held,calendarLock)=>{
        const b=await store.business(businessId);
        if (!b?.calendarId) return {status:'provider_unavailable'};
        return calendarLock(b.calendarId,held=>new AppointmentWorkflow(db.prisma,store,calendar,service,b,
          {callId:action.call.retellCallId,agentId:b.retellAgentId??''},action.callLogId,()=>new Date(),held,env.AREA_TOKEN_SECRET,env.SMS_ENABLED).status(action.id,true));
      });
      console.log(JSON.stringify({operation:action.id,status:result.status}));
      if (!['confirmed','rescheduled','cancelled'].includes(result.status)) process.exitCode=1;
    } catch { console.error(JSON.stringify({operation:action.id,status:'uncertain_outcome'}));process.exitCode=1;}
  }
  await db.prisma.appointmentAction.deleteMany({where:{businessId,state:{in:['PREPARED','WITHDRAWN']},expiresAt:{lt:new Date(Date.now()-86400000)}}});
  const expired={lt:new Date()};
  await db.prisma.appointmentSlot.deleteMany({where:{businessId,expiresAt:expired,actions:{none:{}}}});
  await db.prisma.appointmentVerification.updateMany({where:{businessId,expiresAt:expired},data:{codeDigest:null}});
  await db.prisma.appointmentVerification.deleteMany({where:{businessId,createdAt:{lt:new Date(Date.now()-3600000)},actions:{none:{}}}});
  const attempts = await store.unresolved(businessId);
  console.log(`Checking ${attempts.length} unresolved attempts. Existing events are recovered; missing events may be created after a live availability recheck.`);
  for (const a of attempts) {
    if (await db.prisma.appointmentAction.findFirst({where:{id:a.bookingRequestId,businessId}})) continue;
    try { await service.reconcile(a); console.log(JSON.stringify({ request_id: a.bookingRequestId, result: 'reconciled' })); }
    catch (error) { console.error(JSON.stringify({ request_id: a.bookingRequestId, result: 'unresolved', code: error instanceof AppError ? error.code : 'BOOKING_FAILED' })); process.exitCode = 1; }
  }
} catch { console.error('Reconciliation could not read the database.'); process.exitCode = 1; }
finally { await notifications?.stop(); await db.close(); }
