import type { PrismaClient } from '../../generated/prisma/client.js';
import type { Business } from '../../types/domain.js';
import { businessConfigSchema } from './business.schema.js';
import { AppError } from '../../utils/errors.js';
function decode(row: (Awaited<ReturnType<PrismaClient['business']['findUnique']>> & { googleConnection?: { googleSubject: string | null; selectedCalendarId: string | null; status: string } | null }) | null): Business | null {
  if (!row) return null;
  const config = businessConfigSchema.safeParse(row);
  if (!config.success) throw new AppError('BUSINESS_CONFIGURATION_ERROR', 'The business configuration needs attention.', 503);
  const connection = row.googleConnection;
  return { ...row, ...config.data, calendarId: connection?.status === 'CONNECTED' ? connection.selectedCalendarId : null, googleSubject: connection?.googleSubject ?? null };
}
export class BusinessRepository {
  constructor(private db: PrismaClient) {}
  async byId(id: string) { return decode(await this.db.business.findUnique({ where: { id }, include: { googleConnection: { select: { googleSubject: true, selectedCalendarId: true, status: true } } } })); }
  async byAgent(retellAgentId: string) { return decode(await this.db.business.findUnique({ where: { retellAgentId }, include: { googleConnection: { select: { googleSubject: true, selectedCalendarId: true, status: true } } } })); }
  async byNumber(number: string) {
    const row = await this.db.businessPhoneNumber.findUnique({ where: { number }, include: { business: { include: { googleConnection: { select: { googleSubject: true, selectedCalendarId: true, status: true } } } } } });
    return decode(row?.business ?? null);
  }
}
