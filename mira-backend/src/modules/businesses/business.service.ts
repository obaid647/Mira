import { DateTime } from 'luxon';
import type { Business, Store } from '../../types/domain.js';
import { AppError } from '../../utils/errors.js';
import { businessConfigSchema } from './business.schema.js';
export async function requireBusiness(store: Store, id: string): Promise<Business> {
  const business = await store.business(id);
  if (!business) throw new AppError('BUSINESS_NOT_FOUND', 'I could not find that business.', 404);
  if (!businessConfigSchema.safeParse(business).success) throw new AppError('BUSINESS_CONFIGURATION_ERROR', 'The business configuration needs attention.', 503);
  return business;
}
export async function businessInformation(store: Store, b: Business, now: () => Date) {
  const publication = b.publication;
  if (!publication) throw new AppError('BUSINESS_CONFIGURATION_UNPUBLISHED', 'Business information is currently unavailable.', 503);
  const services = publication.directBooking && b.calendarId ? await store.services(b.id, publication.versionId) : [];
  return { success: true, configuration_version_id: publication.versionId, name: b.name,
    address: b.address || null, phone_number: b.phoneNumber || null, email: publication.publicEmail ?? null, marketing_email: publication.marketingEmail ?? null,
    timezone: b.timezone, operating_hours: b.operatingHours, service_area: b.serviceArea,
    capabilities: {
      direct_booking: services.some(service => service.active && service.durationMinutes !== null),
      lead_capture: publication.leadCapture,
      estimates: false, knowledge_search: false, customer_verification: false, transfer: false, reminders: false, service_area_check: false,
    },
    current_local_time: DateTime.fromJSDate(now(), { zone: b.timezone }).toISO(), is_sample_data: b.isSampleData };
}
