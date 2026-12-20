import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import type { Business } from '../../types/domain.js';
import { businessConfigSchema } from './business.schema.js';
import { AppError } from '../../utils/errors.js';
import type { ImportedConfiguration } from '../configuration/workbook.js';
import { publishedPricing } from '../pricing/pricing.policy.js';

const businessRelations = {
  googleConnection: { select: { googleSubject: true, selectedCalendarId: true, status: true } },
  activeConfiguration: { select: { id: true, label: true, knowledgeLabel: true, approvedAt: true, configuration: true,
    batch: { select: { classification: true, sources: { where: { kind: 'WORKBOOK' }, select: { sha256: true } } } } } },
} satisfies Prisma.BusinessInclude;

function decode(row: Prisma.BusinessGetPayload<{ include: typeof businessRelations }> | null): Business | null {
  if (!row) return null;
  const config = businessConfigSchema.safeParse(row);
  if (!config.success) throw new AppError('BUSINESS_CONFIGURATION_ERROR', 'The business configuration needs attention.', 503);
  const { googleConnection: connection, activeConfiguration: active, ...business } = row;
  const approved = active?.approvedAt ? active.configuration as unknown as ImportedConfiguration : undefined;
  return { ...business, ...config.data, calendarId: connection?.status === 'CONNECTED' ? connection.selectedCalendarId : null, googleSubject: connection?.googleSubject ?? null,
    publication: active && approved ? {
      versionId: active.id, revision: row.publicationRevision, knowledgeVersion: active.knowledgeLabel ?? undefined,
      fixture: active.batch.classification === 'FIXTURE',
      publicEmail: approved.business.public_email,
      directBooking: approved.business.direct_booking_enabled, leadCapture: approved.business.lead_capture_enabled,
      communications: {
        transfer: approved.business.transfer_enabled === true, transferPhone: approved.business.transfer_phone,
      },
      verificationRequired: approved.business.verification_required, serviceAreaCheck: approved.business.service_area_check_enabled, areas: approved.areas,
      appointmentTypes: approved.appointmentTypes,
      pricing: publishedPricing(approved, active.label, active.batch.sources[0]?.sha256),
    } : undefined };
}
export class BusinessRepository {
  constructor(private db: PrismaClient) {}
  async publicationIsCurrent(id: string, versionId: string, revision: number) {
    return !!await this.db.business.findFirst({ where: { id, activeConfigurationId: versionId, publicationRevision: revision }, select: { id: true } });
  }
  async byId(id: string) { return decode(await this.db.business.findUnique({ where: { id }, include: businessRelations })); }
  async byAgent(retellAgentId: string) { return decode(await this.db.business.findUnique({ where: { retellAgentId }, include: businessRelations })); }
  async idByNumber(number: string) {
    const row = await this.db.businessPhoneNumber.findUnique({ where: { number }, select: { businessId: true } });
    return row?.businessId ?? null;
  }
}
