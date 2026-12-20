import { retellContract } from '../src/integrations/retell/appointment-contract.js';
import { z } from 'zod';
import { writeFile, mkdir, readdir, unlink, readFile } from 'node:fs/promises';
import type { ConversationFlowCreateParams } from 'retell-sdk/resources/conversation-flow';
import { retellArguments } from '../src/integrations/retell/retell.schemas.js';

const descriptions: Record<string, string> = {
  service_query: 'Preserve the caller’s service wording, alternatives and negations. Omit when supplying service_ids.',
  service_ids: 'Copy the IDs of the offered services in the complete, confirmed scope. Omit when supplying service_query.',
  question: 'One question about a published business fact, service detail or policy.',
  fact: 'Select a published structured fact. Omit all arguments for startup.',
  location: 'Provide caller-supplied geography and any relevant street address. Keep the same known location across tools.',
  appointment_ref: 'Copy the appointment ID and revision from the verified listing and attach the grant from this call.',
  slot_id: 'Copy the selected ID from the most recent applicable check_availability result.',
  request_id: 'Assign once for the confirmed write and reuse unchanged on retry. Use a new ID after a correction.',
  estimate_request_id: 'Assign once for this calculation and reuse unchanged on retry.',
  inputs: 'Send caller answers with approved field IDs and actual units. For a single service, service_id on the input row may be omitted.',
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

const names = Object.keys(retellArguments) as (keyof typeof retellArguments)[];
const toolId = (name: string) => 'mira-' + name.replaceAll('_', '-');
const startupTool = 'get_business_information';
const flow = {
  model_choice: { type: 'cascading', model: 'gpt-4.1' },
  flex_mode: false,
  start_speaker: 'agent',
  start_node_id: 'mira-startup',
  default_dynamic_variables: {
    mira_business_name: '', mira_startup_success: '', mira_startup_execution: '',
    mira_hours: '', mira_address: '', mira_phone: '', mira_email: '', mira_timezone: '',
    mira_services: '', mira_services_truncated: '', mira_capabilities: '',
  },
  global_prompt: await readFile(new URL('../docs/retell-agent-prompt.md', import.meta.url), 'utf8'),
  tools: names.map(name => ({
    type: 'custom' as const,
    name,
    tool_id: toolId(name),
    description: retellContract[name].description,
    url: 'https://mira-staging.example/api/retell/' + name.replaceAll('_', '-'),
    method: 'POST' as const,
    headers: { 'x-api-key': 'REPLACE_WITH_TENANT_TOOLS_KEY' },
    args_at_root: false,
    parameters: parameterSchema(name),
    timeout_ms: 26_000,
    max_retry: 0,
    speak_during_execution: false,
    ...(name === startupTool ? {
      execution_status_variable: 'mira_startup_execution',
      response_variables: {
        mira_business_name: 'name', mira_startup_success: 'success', mira_hours: 'operating_hours',
        mira_address: 'address', mira_phone: 'phone_number', mira_email: 'email', mira_timezone: 'timezone',
        mira_services: 'services', mira_services_truncated: 'services_truncated', mira_capabilities: 'capabilities',
      },
    } : {}),
  })),
  nodes: [
    {
      id: 'mira-startup', name: 'Load approved business information', type: 'function',
      tool_id: toolId(startupTool), tool_type: 'local', wait_for_result: true, speak_during_execution: false,
      instruction: { type: 'prompt', text: 'Send exactly empty arguments {}. Wait silently for the result.' },
      edges: [{
        id: 'mira-startup-ok', destination_node_id: 'mira-assistance',
        transition_condition: { type: 'equation', operator: '&&', equations: [
          { left: '{{mira_startup_execution}}', operator: '==', right: 'success' },
          { left: '{{mira_startup_success}}', operator: '==', right: 'true' },
          { left: '{{mira_business_name}}', operator: '!=', right: '' },
        ] },
      }],
      else_edge: {
        id: 'mira-startup-failed', destination_node_id: 'mira-unavailable',
        transition_condition: { type: 'prompt', prompt: 'Startup did not return the approved business context.' },
      },
    },
    {
      id: 'mira-assistance', name: 'Assist the caller', type: 'subagent',
      instruction: { type: 'prompt', text: 'Greet the caller using the approved business name {{mira_business_name}}. Then follow the receptionist instructions. The approved startup context is address {{mira_address}}, phone {{mira_phone}}, email {{mira_email}}, timezone {{mira_timezone}}, hours {{mira_hours}}, services {{mira_services}}, services_truncated {{mira_services_truncated}}, capabilities {{mira_capabilities}}. Use the original startup result throughout the call.' },
      tool_ids: names.map(toolId),
      edges: [{
        id: 'mira-finished', destination_node_id: 'mira-end',
        transition_condition: { type: 'prompt', prompt: 'The caller is done and any requested action has already been addressed.' },
      }],
    },
    { id: 'mira-unavailable', type: 'end', instruction: { type: 'static_text',
      text: 'I cannot retrieve the business information right now. Please try again later.' } },
    { id: 'mira-end', type: 'end', instruction: { type: 'prompt', text: 'Say a brief goodbye if appropriate.' } },
  ],
} satisfies ConversationFlowCreateParams;
await writeFile('docs/retell-flow-draft.json', JSON.stringify(flow, null, 2) + '\n');
