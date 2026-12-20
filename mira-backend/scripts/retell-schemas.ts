import { retellContract } from '../src/integrations/retell/appointment-contract.js';
import { z } from 'zod';
import { writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import { retellArguments } from '../src/integrations/retell/retell.schemas.js';

const descriptions: Record<string, string> = {
  service_query: 'Preserve the caller’s service wording, alternatives and negations. Omit when supplying service_ids.',
  service_ids: 'Copy the IDs of the offered services in scope. Omit when supplying service_query.',
  question: 'One question about a published business fact, service detail or policy.',
  fact: 'Select a published structured fact. Omit all arguments for startup.',
  location: 'Provide caller-supplied geography and any relevant street address. Keep the same known location across tools.',
  appointment_ref: 'Copy the appointment ID and revision from the verified listing and attach the grant from this call.',
  preferred_time: 'Requested start in 24-hour HH:mm in the business timezone. The tool ranks exact matches first, then nearby alternatives within the allowed dates and times.',
  time_from: 'Earliest acceptable start, inclusive, in 24-hour HH:mm in the business timezone.',
  time_to: 'Latest acceptable start, inclusive, in 24-hour HH:mm in the business timezone.',
  slot_id: 'Copy the selected ID from the most recent applicable check_availability result.',
  request_id: 'Assign once for this action and reuse unchanged with identical arguments on retry. Use a new ID for a new or corrected action.',
  estimate_request_id: 'Reuse this ID while correcting an incomplete request and on identical retries. Use a new ID for changes to a saved estimate.',
  inputs: 'Copy approved field IDs and send the caller’s actual values and units. Include the complete set of valid answers on retry. For multiple services, include service_id on every input row.',
  authorization: 'Copy the private verification grant for this call.',
  challenge_id: 'Copy the challenge ID after the caller completes the private browser step.',
  after: 'Copy the next_cursor from the last verified page.',
};
export function parameterSchema(name: keyof typeof retellArguments) {
  const { $schema: _dialect, ...json } = z.toJSONSchema(retellArguments[name], { io: 'input' });
  json.description = retellContract[name].description;
  for (const [key, property] of Object.entries(json.properties ?? {})) {
    if (typeof property === 'object') property.description = descriptions[key] ?? property.description;
  }
  if (json.type !== 'object' || !json.properties) throw Error('Expected an object schema for ' + name);
  return { ...json, type: 'object' as const, properties: json.properties };
}

const directory = 'docs/retell-functions';
await mkdir(directory, { recursive: true });
const expected = new Set(Object.keys(retellArguments).map(name => name + '.json'));
for (const name of Object.keys(retellArguments) as (keyof typeof retellArguments)[]) {
  await writeFile(directory + '/' + name + '.json', JSON.stringify(parameterSchema(name), null, 2) + '\n');
}
for (const entry of await readdir(directory, { withFileTypes: true })) {
  if (entry.isFile() && /^[a-z][a-z_]*[.]json$/.test(entry.name) && !expected.has(entry.name)) {
    await unlink(directory + '/' + entry.name);
  }
}
console.log(`Wrote ${Object.keys(retellArguments).length} shared Retell parameter schemas.`);
