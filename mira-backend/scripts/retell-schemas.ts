import { appointmentContract, communicationsContract } from '../src/integrations/retell/appointment-contract.js';
import { z } from 'zod';
import { writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import { retellArguments } from '../src/integrations/retell/retell.schemas.js';

const descriptions: Record<string, string> = {
  service_query: 'The work the caller requested. Preserve separate services, alternatives, and negations.',
  service_ids: 'Copy the service_id from each verified resolve_service_request match relevant to this request. Do not use candidate IDs.',
  fact: 'Omit this at startup or to refresh the business context. Select the approved field to retrieve for a specific question.',
  purpose: 'Choose information, coverage, estimate, or booking for the current caller goal.',
  detail_field: 'Select one approved detail field or all. Omit for basic service identification.',
  location: 'Supply the confirmed location as structured fields. Ask if the country or another needed field is missing.',
  include_appointments: 'When submitting a challenge ID, use true for the first appointment page or false for authorization only.',
  routine_intents: 'Optionally record routine customer intents for this proposal. Live policy decisions use handle_call_policy.',
  question: 'A specific customer question about business policy. Ask separately about unrelated topics.',
  country: 'The two-letter country code for the service location.',
  region: 'The state, province, or other region of the service location.',
  city: 'The city or town of the service location.',
  postal_code: 'The postal code of the service location. Do not include a street address.',
  slot_id: 'Copy the selected slot_id from check_availability for this exact request and call.',
  action_token: 'Copy the original prepared action token. Reuse it for status and retries.',
  authorization: 'Copy the private verification grant returned for this call.',
  challenge_id: 'Copy the challenge ID from access_appointments. The customer confirms the SMS link in their browser.',
  appointment_id: 'Copy the verified appointment selection from access_appointments.',
  request_id: 'Assign once for this proposal and reuse on retry. Use a fresh ID for corrected details.',
  appointment_type_id: 'Use an eligible published type ID shared by the requested services.',
  date_from: 'First local date in an inclusive search range. Supply date_to as well.',
  date_to: 'Last local date in an inclusive search range.',
  date: 'Search this local date. Omit all date fields to find the earliest available appointment.',
  pricing_context_id: 'Copy the unexpired ID from resolve_service_request pricing section for this exact scope. Refresh it if scope, location, or publication changes.',
  estimate_request_id: 'Use one stable identifier for this calculation. Reuse it and all arguments on retry. Start a new identifier after corrections or a scope or location change.',
  service_area: 'If required, copy the successful resolve_service_request coverage token and the exact confirmed location for the complete project scope.',
  inputs: 'Send only caller-provided answers using approved field IDs and units. Use decimal strings for quantities, boolean literals for yes or no, and null for explicitly unknown values. The backend calculates all prices.',
};

const toolDescriptions: Partial<Record<keyof typeof retellArguments, string>> = {
  ...Object.fromEntries(Object.entries({ ...appointmentContract, ...communicationsContract }).map(([name,s])=>[name,s.description])),
  resolve_service_request: 'Send either service_query to identify the requested work or service_ids from matches for the confirmed scope. Reuse those IDs for coverage, estimates, bookings, and information with detail_field. Clarify partial or ambiguous scope before estimating or booking.',
  search_business_knowledge: 'Look up one specific approved policy question. Mira records missing, conflicting, or unavailable answers.',
  calculate_estimate: 'Calculate a preliminary, non-binding range based on supplied details. If estimated, read the tax status and assumptions and say that the range may change and requires staff review before an official quote.',
};

const directory = 'docs/retell-functions';
await mkdir(directory, { recursive: true });
const expected = new Set(Object.keys(retellArguments).map(name => name + '.json'));
for (const [name, schema] of Object.entries(retellArguments)) {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, { io: 'input' });
  if (toolDescriptions[name as keyof typeof retellArguments]) json.description = toolDescriptions[name as keyof typeof retellArguments];
  for (const [key, property] of Object.entries(json.properties ?? {})) {
    if (typeof property === 'object') {
      property.description = descriptions[key] ?? property.description ?? 'Verified caller information for ' + key.replaceAll('_', ' ') + '.';
    }
  }
  await writeFile(directory + '/' + name + '.json', JSON.stringify(json, null, 2) + '\n');
}
for (const entry of await readdir(directory, { withFileTypes: true })) {
  if (entry.isFile() && /^[a-z][a-z_]*[.]json$/.test(entry.name) && !expected.has(entry.name)) {
    await unlink(directory + '/' + entry.name);
  }
}
console.log(`Wrote ${Object.keys(retellArguments).length} shared Retell parameter schemas.`);
