import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import type { Business } from '../../types/domain.js';
import { businessConfigSchema } from './business.schema.js';
import { AppError } from '../../utils/errors.js';
import type { ImportedConfiguration } from '../configuration/workbook.js';

const businessRelations = {
  googleConnection: { select: { googleSubject: true, selectedCalendarId: true, status: true } },
  activeConfiguration: { select: { id: true, approvedAt: true, configuration: true, batch: { select: { classification: true } } } },
} satisfies Prisma.BusinessInclude;

function decode(row: Prisma.BusinessGetPayload<{ include: typeof businessRelations }> | null): Business | null {
  if (!row) return null;
  const config = businessConfigSchema.safeParse(row);
  if (!config.success) throw new AppError('BUSINESS_CONFIGURATION_ERROR', 'The business configuration needs attention.', 503);
  const { googleConnection: connection, activeConfiguration: active, ...business } = row;
  const approved = active?.approvedAt ? (active.configuration as unknown as ImportedConfiguration).business : undefined;
  return { ...business, ...config.data, calendarId: connection?.status === 'CONNECTED' ? connection.selectedCalendarId : null, googleSubject: connection?.googleSubject ?? null,
    publication: active && approved ? {
      versionId: active.id, fixture: active.batch.classification === 'FIXTURE',
      publicEmail: approved.public_email, marketingEmail: approved.marketing_email,
      directBooking: approved.direct_booking_enabled, leadCapture: approved.lead_capture_enabled,
    } : undefined };
}
export class BusinessRepository {
  constructor(private db: PrismaClient) {}
  async byId(id: string) { return decode(await this.db.business.findUnique({ where: { id }, include: businessRelations })); }
  async byAgent(retellAgentId: string) { return decode(await this.db.business.findUnique({ where: { retellAgentId }, include: businessRelations })); }
  async byNumber(number: string) {
    const row = await this.db.businessPhoneNumber.findUnique({ where: { number }, include: { business: { include: businessRelations } } });
    return decode(row?.business ?? null);
  }
}
