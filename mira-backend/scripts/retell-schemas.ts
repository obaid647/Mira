import { appointmentContract } from '../src/integrations/retell/appointment-contract.js';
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
  slot_id: 'Copy the selected slot_id from check_availability for this exact request and call.',
  action_token: 'Copy the original prepared action token. Reuse it for status and retries.',
  authorization: 'Copy the private verification grant returned for this call.',
  challenge_id: 'Copy the challenge identifier. Never include a verification code in the tool arguments.',
  appointment_id: 'Copy the verified appointment selection from lookup_appointment.',
  request_id: 'Assign once for this proposal and reuse on retry. Use a fresh ID for corrected details.',
  appointment_type_id: 'Use an eligible published type ID shared by the requested services.',
  date_from: 'First local date in an inclusive search range. Supply date_to as well.',
  date_to: 'Last local date in an inclusive search range.',
  date: 'Search this local date. Omit all date fields to find the earliest available appointment.',
  sms_consent: 'Set true only after the caller agrees to receive a confirmation text at customer_phone.',
  lead_request_id: 'Use the same request identifier and arguments when retrying a lead.',
  pricing_context_id: 'Copy the unexpired ID from get_pricing_requirements for this exact scope. Refresh it if scope, location, or publication changes.',
  estimate_request_id: 'Use one stable identifier for this calculation. Reuse it and all arguments on retry. Start a new identifier after corrections or a scope or location change.',
  service_area: 'If required, copy the successful verify_service_area token and the exact confirmed location for the complete project scope.',
  inputs: 'Send only caller-provided answers using approved field IDs and units. Use decimal strings for quantities, boolean literals for yes or no, and null for explicitly unknown values. The backend calculates all prices.',
};

const toolDescriptions: Partial<Record<keyof typeof retellArguments, string>> = {
  ...Object.fromEntries(Object.entries(appointmentContract).map(([name,s])=>[name,s.description])),
  get_pricing_requirements: 'Get questions and approved input rules for the complete supported get_services scope, then set up a short-lived pricing context.',
  calculate_estimate: 'Calculate a preliminary, non-binding range based on supplied details. If estimated, read the tax status and assumptions and say that the range may change and requires staff review before an official quote.',
};

await mkdir('docs/retell-functions', { recursive: true });
for (const [name, schema] of Object.entries(retellArguments)) {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, { io: 'input' });
  if (toolDescriptions[name as keyof typeof retellArguments]) json.description = toolDescriptions[name as keyof typeof retellArguments];
  for (const [key, property] of Object.entries(json.properties ?? {})) {
    if (typeof property === 'object') {
      property.description = name === 'get_pricing_requirements' && key === 'service_query'
        ? 'Copy the complete service query already verified by get_services.' :
        descriptions[key] ?? property.description ?? 'Verified caller information for ' + key.replaceAll('_', ' ') + '.';
    }
  }
  await writeFile('docs/retell-functions/' + name + '.json', JSON.stringify(json, null, 2) + '\n');
}
console.log(`Wrote ${Object.keys(retellArguments).length} shared Retell parameter schemas.`);
