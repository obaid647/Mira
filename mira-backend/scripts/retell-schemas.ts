import { z } from 'zod';
import { writeFile, mkdir } from 'node:fs/promises';
import { retellArguments } from '../src/integrations/retell/retell.schemas.js';

const descriptions: Record<string, string> = {
  service_query: 'The service request in the caller’s own words.',
  service_id: 'Copy the verified service ID from get_services.',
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
console.log('Wrote five shared Retell parameter schemas.');
