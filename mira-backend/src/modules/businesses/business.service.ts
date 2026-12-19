import { DateTime } from 'luxon';
import type { Business, Store } from '../../types/domain.js';
import { AppError } from '../../utils/errors.js';
import { businessConfigSchema } from './business.schema.js';
import { publicationMetadata, requirePublication } from '../configuration/configuration.policy.js';
import { areaCheckAvailable } from '../service-area/coverage.js';
import { estimatesAvailable } from '../pricing/pricing.policy.js';

export const businessFacts = ['hours', 'public_contact', 'marketing_email', 'timezone', 'appointment_types', 'coverage_summary', 'human_transfer'] as const;
export type BusinessFact = typeof businessFacts[number];

function contact(b: Business) {
  return { address: b.address || null, phone_number: b.phoneNumber || null, email: b.publication?.publicEmail ?? null };
}
export async function requireBusiness(store: Store, id: string): Promise<Business> {
  const business = await store.business(id);
  if (!business) throw new AppError('BUSINESS_NOT_FOUND', 'I could not find that business.', 404);
  if (!businessConfigSchema.safeParse(business).success) throw new AppError('BUSINESS_CONFIGURATION_ERROR', 'The business configuration needs attention.', 503);
  return business;
}
export async function businessInformation(store: Store, b: Business, now: () => Date, areaSecret?: string, pricingInstalled = false,
  smsEnabled = false, testedTransfer = false, customerVerification = false) {
  const publication = requirePublication(b);
  const localTime = DateTime.fromJSDate(now(), { zone: b.timezone });
  const areaAvailable = areaCheckAvailable(b, areaSecret);
  const [services, knowledgeSearch] = await Promise.all([
    (publication.appointmentTypes.length && b.calendarId) || (publication.directBooking && b.calendarId) || (pricingInstalled && publication.pricing?.enabled)
      ? store.services(b.id, publication.versionId) : [],
    store.hasKnowledge(b.id, publication.versionId),
  ]);
  const bookableTypes=publication.appointmentTypes.filter(t=>b.calendarId && t.ai_bookable && t.staff_review_required===false
    && (!t.calendar_ref || t.calendar_ref===b.calendarId) && (t.purpose!=='direct'||publication.directBooking)
    && services.some(s=>s.active && s.profile?.appointmentTypeIds?.includes(t.appointment_type_id)));
  const publicContact = contact(b);
  const communications = publication.communications;
  return { ...publicationMetadata(b), name: b.name, ...publicContact, marketing_email: null,
    staff_term: communications?.staffFollowUp ? communications.staffTerm ?? 'staff' : null,
    timezone: b.timezone, operating_hours: b.operatingHours, service_area: b.serviceArea,
    capabilities: {
      appointment_booking: bookableTypes.length>0,
      direct_booking: bookableTypes.some(t=>t.purpose==='direct'),
      lead_capture: publication.leadCapture,
      estimates: pricingInstalled && estimatesAvailable(b, services, localTime.toISODate()!, areaAvailable),
      knowledge_search: knowledgeSearch, customer_verification: customerVerification, transfer: testedTransfer,
      sms_updates: smsEnabled && communications?.smsUpdates === true, reminders: smsEnabled && communications?.reminders === true,
      staff_followup: communications?.staffFollowUp === true, marketing_redirection: communications?.marketingRedirection === true,
      service_area_check: areaAvailable,
    },
    current_local_time: localTime.toISO(),
    sources: [{ sheet: 'Business Info', key: 'business_name' }, { sheet: 'Business Info', key: 'timezone' },
      ...contactSources(publicContact),
      ...sheetSource('Business Hours', Object.keys(b.operatingHours).length), ...sheetSource('Service Areas', b.serviceArea.length)] };
}

const businessInfoKeys = (keys: string[]) => keys.map(key => ({ sheet: 'Business Info', key }));
const sheetSource = (sheet: string, count: number) => count ? [{ sheet }] : [];

function contactSources(values: ReturnType<typeof contact>) {
  return businessInfoKeys([...(values.address ? ['public_address'] : []), ...(values.phone_number ? ['public_phone'] : []),
    ...(values.email ? ['public_email'] : [])]);
}

export function businessFact(b: Business, fact: Exclude<BusinessFact, 'human_transfer'>, confirmedSolicitor = false) {
  const publication = requirePublication(b);
  const publicContact = contact(b);
  const marketingEmail = confirmedSolicitor && publication.communications?.marketingRedirection ? publication.marketingEmail : undefined;
  const facts = {
    hours: { value: Object.keys(b.operatingHours).length ? b.operatingHours : null,
      sources: sheetSource('Business Hours', Object.keys(b.operatingHours).length) },
    public_contact: { value: Object.values(publicContact).some(Boolean) ? publicContact : null, sources: contactSources(publicContact) },
    marketing_email: { value: marketingEmail ?? null, sources: businessInfoKeys(marketingEmail ? ['marketing_email'] : []) },
    timezone: { value: b.timezone, sources: businessInfoKeys(['timezone']) },
    appointment_types: { value: publication.appointmentTypes.length ? publication.appointmentTypes.map(type => ({
      appointment_type_id: type.appointment_type_id, name: type.name, purpose: type.purpose, location: type.location,
      duration_minutes: type.duration_minutes,
    })) : null,
      sources: publication.appointmentTypes.map(type => ({ sheet: 'Appointments', row: type.sourceRow })) },
    coverage_summary: { value: b.serviceArea.length ? b.serviceArea : null, sources: sheetSource('Service Areas', b.serviceArea.length) },
  };
  return { ...publicationMetadata(b), fact, status: facts[fact].value === null ? 'missing' : 'verified', ...facts[fact] };
}
