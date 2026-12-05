import { z } from 'zod';
import { writeFile, mkdir } from 'node:fs/promises';
import { retellArguments } from '../src/integrations/retell/retell.schemas.js';

const descriptions: Record<string, string> = {
  service_query: 'The work the caller requested. Preserve separate services, alternatives, and negations.',
  service_id: 'Copy the service_id from a verified get_services match.',
  service_ids: 'Copy the service_id from each verified get_services match relevant to this request. Do not use candidate IDs.',
  fact: 'Omit this at startup or to refresh the business context. Select the approved field to retrieve for a specific question.',
  field: 'Select the type of service detail needed. Omit to retrieve all approved detail fields.',
  question: 'A specific customer question about business policy. Ask separately about unrelated topics.',
  question_summary: 'Paraphrase the unanswered policy or service question without names, contact details, addresses, order IDs, or other caller details.',
  country: 'The two-letter country code for the service location.',
  region: 'The state, province, or other region of the service location.',
  city: 'The city or town of the service location.',
  postal_code: 'The postal code of the service location. Do not include a street address.',
  appointment_start: 'Copy the selected slot start exactly, including its timezone offset.',
  sms_consent: 'Set true only after the caller agrees to receive a confirmation text at customer_phone.',
  lead_request_id: 'Use the same request identifier and arguments when retrying a lead.',
};

await mkdir('docs/retell-functions', { recursive: true });
for (const [name, schema] of Object.entries(retellArguments)) {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, { io: 'input' });
  for (const [key, property] of Object.entries(json.properties ?? {})) {
    if (typeof property === 'object') property.description = descriptions[key] ?? 'Verified caller information for ' + key.replaceAll('_', ' ') + '.';
  }
  // The dashboard accepts primitive properties. Server and OpenAPI validation keep the full constraints.
  const output = name === 'create_appointment' ? {
    ...json, properties: Object.fromEntries(Object.entries(json.properties ?? {}).map(([key, value]) => {
      const property = value as { type: string; description: string };
      return [key, { type: property.type, description: property.description }];
    })),
  } : json;
  await writeFile('docs/retell-functions/' + name + '.json', JSON.stringify(output, null, 2) + '\n');
}
console.log(`Wrote ${Object.keys(retellArguments).length} shared Retell parameter schemas.`);
