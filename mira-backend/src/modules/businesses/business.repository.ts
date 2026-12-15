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
      publicEmail: approved.business.public_email, marketingEmail: approved.business.marketing_email,
      directBooking: approved.business.direct_booking_enabled, leadCapture: approved.business.lead_capture_enabled,
      communications: {
        smsUpdates: approved.business.sms_updates_enabled === true, reminders: approved.business.reminders_enabled === true,
        reminderLeadMinutes: approved.business.reminder_lead_minutes ?? 1440,
        staffFollowUp: approved.business.staff_followup_enabled === true, staffDestinations: approved.business.staff_sms_destinations ?? [],
        staffTerm: approved.business.staff_term, callbackWithinMinutes: approved.business.callback_within_minutes,
        transfer: approved.business.transfer_enabled === true, transferPhone: approved.business.transfer_phone,
        marketingRedirection: approved.business.marketing_redirection_enabled === true,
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
  async byNumber(number: string) {
    const row = await this.db.businessPhoneNumber.findUnique({ where: { number }, include: { business: { include: businessRelations } } });
    return decode(row?.business ?? null);
  }
}
