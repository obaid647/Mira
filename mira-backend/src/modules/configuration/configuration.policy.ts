import type { BookingPolicy, Business, Service } from '../../types/domain.js';
import { AppError } from '../../utils/errors.js';
import type { ImportedConfiguration, ImportedService } from './workbook.js';

export type ProfileDetails = ImportedService & { booking?: BookingPolicy & { durationMinutes: number } };

export function serviceProfile(config: ImportedConfiguration, service: ImportedService): ProfileDetails {
  if (!config.business.direct_booking_enabled || !service.offered || config.business.verification_required || config.business.service_area_check_enabled) return service;
  const direct = config.appointmentTypes.filter(type => service.appointment_type_ids.includes(type.appointment_type_id)
    && type.purpose === 'direct' && type.ai_bookable && !type.staff_review_required);
  const appointment = direct[0];
  if (direct.length !== 1 || appointment?.location !== 'on_site') return service;
  return { ...service, booking: {
    durationMinutes: appointment.duration_minutes,
    minimumNoticeMinutes: Math.max(config.business.booking_notice_minutes, appointment.lead_time_minutes),
    bufferBeforeMinutes: appointment.buffer_before_minutes,
    bufferAfterMinutes: appointment.buffer_after_minutes,
  } };
}

export function profileService(businessId: string, id: string, profile: ProfileDetails, sourceRow: number): Service {
  return { id, businessId, name: profile.service_name, description: profile.description, aliases: profile.aliases,
    active: profile.offered, emergencyEligible: profile.emergency_eligible, durationMinutes: profile.booking?.durationMinutes ?? null,
    bookingPolicy: profile.booking, profile: { appointmentTypeIds: profile.appointment_type_ids, externalId: profile.service_id, sourceRow,
      inclusions: profile.inclusions, exclusions: profile.exclusions, restrictions: profile.restrictions,
      estimatesEnabled: profile.estimates_enabled, manualQuoteRequired: profile.manual_quote_required } };
}

export function requireCurrentConfiguration(business: Business, versionId: string | undefined, revision?: number) {
  if (versionId && (business.publication?.versionId !== versionId
    || (revision !== undefined && business.publication.revision !== revision))) throw contextRequired();
}

export function contextRequired() {
  return new AppError('BUSINESS_CONTEXT_REQUIRED', 'Retrieve current business information before continuing.', 409);
}

export function requirePublication(business: Business) {
  if (!business.publication) throw new AppError('BUSINESS_CONFIGURATION_UNPUBLISHED', 'Business information is currently unavailable.', 503);
  return business.publication;
}

export function publicationMetadata(business: Business) {
  const publication = requirePublication(business);
  return { success: true as const, configuration_version_id: publication.versionId,
    knowledge_version: publication.knowledgeVersion ?? null, is_sample_data: business.isSampleData };
}
