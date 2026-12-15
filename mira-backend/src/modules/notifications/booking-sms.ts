import { DateTime } from 'luxon';

export function bookingSms(business: { name: string; timezone: string; phoneNumber: string }, serviceName: string, startTime: Date,
  event = 'booking-confirmation', location?: string): string {
  const local = DateTime.fromJSDate(startTime, { zone: business.timezone }).setLocale('en-CA');
  const time = `${local.toFormat('ccc, LLL d, yyyy')} at ${local.toFormat('h:mm a ZZZZ')} (${business.timezone})`;
  const message = event === 'appointment-cancelled' ? `Your ${serviceName} appointment on ${time} was cancelled`
    : event === 'appointment-rescheduled' ? `Your ${serviceName} appointment was moved to ${time}`
    : event === 'appointment-reminder' ? `Reminder: your ${serviceName} appointment is on ${time}`
    : `Your ${serviceName} appointment is confirmed for ${time}`;
  const address = location && event !== 'appointment-cancelled' ? ` at ${location}` : '';
  return `${business.name}: ${message}${address}.${business.phoneNumber ? ` Questions? Call ${business.phoneNumber}.` : ''}`;
}
