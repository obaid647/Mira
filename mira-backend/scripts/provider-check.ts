import { parseEnv } from '../src/config/env.js';
import { createDatabase } from '../src/config/database.js';
import { createStore } from '../src/config/store.js';
import { DatabaseCalendarCredentials } from '../src/integrations/google-calendar/credentials.js';
import { GoogleCalendar } from '../src/integrations/google-calendar/calendar.service.js';
import { Retell } from 'retell-sdk';
import { businessArgument } from './business-argument.js';
const businessId = businessArgument();
const env = parseEnv(process.env), db = createDatabase(env), store = createStore(db.prisma);
try {
  await store.ping();
  console.log('PostgreSQL: connection verified.');
  const business = await store.business(businessId);
  if (!business) throw new Error();
  try {
    const now = new Date();
    await new GoogleCalendar(new DatabaseCalendarCredentials(env, db.prisma), env.CALENDAR_TIMEOUT_MS).busy(business, { start: now, end: new Date(now.getTime() + 86400000) });
    console.log('Google Calendar: live FreeBusy verified. Event creation requires the explicit live booking test.');
  } catch { console.log('Google Calendar: unavailable; check this business connection.'); process.exitCode = 1; }
  if (env.RETELL_API_KEY && business.retellAgentId) {
    try { await new Retell({ apiKey: env.RETELL_API_KEY, timeout: 8000, maxRetries: 0 }).agent.retrieve(business.retellAgentId); console.log('Retell: assigned agent verified. A live phone call still requires manual testing.'); }
    catch { console.log('Retell: agent check failed.'); process.exitCode = 1; }
  } else { console.log('Retell: agent configuration missing.'); process.exitCode = 1; }
} catch { console.error('Provider checks failed. Check configuration and the explicit business ID.'); process.exitCode = 1; }
finally { await db.close(); }
