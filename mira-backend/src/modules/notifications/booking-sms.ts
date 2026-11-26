import { DateTime } from 'luxon';

export function bookingSms(business: { name: string; timezone: string; phoneNumber: string }, serviceName: string, startTime: Date): string {
  const local = DateTime.fromJSDate(startTime, { zone: business.timezone }).setLocale('en-CA');
  return `${business.name}: Your ${serviceName} appointment is confirmed for ${local.toFormat('ccc, LLL d, yyyy')} at ${local.toFormat('h:mm a ZZZZ')} (${business.timezone}). Questions? Call ${business.phoneNumber}.`;
}
