# Retell staging setup

The eight [parameter schemas](retell-functions/) are generated from the backend validators. Run `npm run retell:schemas` under Node 24 from the backend directory to regenerate them. Configure the agent and its prompts in Retell.

1. Use an isolated staging backend with CONFIGURATION_ENVIRONMENT=sandbox and a disposable PostgreSQL database. Apply migrations there and verify /ready and /openapi.json.
2. Configure the tools on an unpublished voice agent with the tenant's voice and locale. Use the JSON filename stem as the exact function name and the corresponding hyphenated path below `/api/retell/`. Set each tool to POST and supply the tenant's tools credential in `x-api-key`. Use the signed envelope, leave Payload args only off, wait for results, and keep Flex Mode off.
3. Register the staging agent, tenant tools credential and dedicated inbound number through the existing operator APIs. Configure /api/webhooks/retell and the existing selected Google Calendar. Enable the verification SMS configuration and signed Twilio inbound/status webhooks only on the dedicated test sender.
4. Verify the empty startup request runs before the greeting, and that the startup result remains in the subagent's context. Update the draft instructions using the conversation rules below and test them on real inbound staging calls. Check the exact verification SMS question, explicit consent and interruption metadata in the private lookup flow.
5. Check the following request counts after startup with complete caller details and enabled capabilities.

| Scenario | Calls |
|---|---:|
| Hours, contact, address or listed service | 0 |
| Detailed FAQ, complete estimate or lead | 1 |
| New booking or private lookup from scratch | 2 |
| Estimate then booking, or cancellation from scratch | 3 |
| Move from scratch | 4 |

Exercise two unrelated published fixtures. Verify missing measurements, equivalent province names, coverage conflict, denied verification, expired grants, stale slots, interruptions, duplicate writes and provider timeouts. Inspect the actual Calendar and lead records for duplicates, and listen for internal identifiers or unsupported claims. Confirm provider receipts contain no verification text body. Check that Twilio STOP suppresses verification and that a verified START requires fresh signed consent.

## Estimate instructions for the Retell draft

- Copy the approved `field_id` values in the service's `estimate_questions`. Ask the published questions for required fields without defaults, and gather the location fields listed in `estimate_location_fields`. Use the caller's actual measurement and unit. Supply the known answers and location in one `calculate_estimate` call.
- On `missing_information` or `missing_location`, keep `accepted_inputs` and any known location details. Use `approved_fields` to fix a field ID when its intended meaning is clear, and ask the caller to resolve conflicting answers or uncertain units. Use the returned questions and `missing_fields` for gaps. Include the complete corrected request with the original `estimate_request_id`.
- Give a range only on `estimated`. State the returned currency, tax treatment, and assumptions, and explain that staff review is required. When `manual_quote_required` is returned, follow the approved staff-assistance process.

## Conversation rules for the Retell draft

- When a caller asks to book and then selects an offered time, call `create_appointment` as soon as you have the required details. For example, after offering 9:15 or 11:00 to a caller who wants to book, “9:15 works” is enough. For a caller who only asks what times are available, use `check_availability` and present the options.
- Use the verified listing to identify the appointment to move or cancel. Call `reschedule_appointment` when the caller asks to move it and chooses a replacement time. Call `cancel_appointment` when the caller clearly asks to cancel the identified appointment.
- Call `create_lead` when the caller asks for staff follow-up and has provided or agreed to the callback number. Use private verification when the number requires it.
- Disclose applicable `fee_policy` from availability or the verified listing before acting. Ask only for missing details or to resolve ambiguity, such as which appointment the caller means or whether an interrupted reply was a selection. When the decision is clear, proceed directly.
- For a verification text, ask “May I send a verification text to the number ending in XXXX?” and wait for an explicit yes. Send the phone to `access_appointments` only after that consent. If the tool returns `confirmation_required`, use its question. Wait for the caller to confirm in the private browser before submitting the challenge ID.
- Use `confirmed` for a successful booking, `rescheduled` for a move, `cancelled` for a cancellation, and `lead_recorded` for a saved lead. Describe `operation_pending` as unresolved and retry with the same tool, request ID, and arguments. On a conflict or expired slot, offer fresh availability. On a provider failure, explain that the action could not be completed and use the configured staff fallback when available.

## Coordinated cutover

Keep the incumbent deployed backend artifact and a copy of its matching agent available through staging. Drain incumbent calls and reconcile writes before switching the matched pair. Stop the incumbent outbound SMS worker before applying the direct-interface migration. It marks unsent appointment and staff notifications as suppressed, preserves recorded delivery outcomes and prevents further optional messages from entering the queue. Provider callbacks can still record the outcome of messages already submitted. Route inbound traffic to the updated agent once its startup and write flows pass staging.

For the natural conversation update, apply `202612200001_direct_write_consent` before enabling the updated backend. It removes the appointment journal's transcript evidence requirement and preserves existing rows. Validate the updated tool descriptions and draft against that backend in staging before switching inbound traffic.
