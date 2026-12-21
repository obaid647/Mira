# Retell staging setup

The eight [parameter schemas](retell-functions/) are generated from the backend validators. Run `npm run retell:schemas` under Node 24 from the backend directory to regenerate them. Configure the agent and its prompts in Retell.

1. Use an isolated staging backend with CONFIGURATION_ENVIRONMENT=sandbox and a disposable PostgreSQL database. Apply migrations there and verify /ready and /openapi.json.
2. Configure the tools on an unpublished voice agent with the tenant's voice and locale. Use the JSON filename stem as the exact function name and the corresponding hyphenated path below `/api/retell/`. Set each tool to POST and supply the tenant's tools credential in `x-api-key`. Use the signed envelope, leave Payload args only off, wait for results, and keep Flex Mode off.
3. Register the staging agent, tenant tools credential and dedicated inbound number through the existing operator APIs. Configure /api/webhooks/retell and the existing selected Google Calendar. Enable the verification SMS configuration and signed Twilio inbound/status webhooks only on the dedicated test sender.
4. Verify the empty startup request runs before the greeting, and that the startup result remains in the subagent's context. Update the draft instructions using the conversation rules below and test them on real inbound staging calls. Try different verification SMS questions, clear affirmative replies, and a caller interrupting before the question finishes.
5. Check the following request counts after startup with complete caller details and enabled capabilities.

| Scenario | Calls |
|---|---:|
| Hours, contact, address or listed service | 0 |
| Detailed FAQ, complete estimate or lead | 1 |
| New booking or private lookup from scratch | 2 |
| Estimate then booking, or cancellation from scratch | 3 |
| Move from scratch | 4 |

Exercise two unrelated published fixtures. Verify missing measurements, equivalent province names, coverage conflict, denied verification, expired grants, stale slots, interruptions, duplicate writes and provider timeouts. Inspect the actual Calendar and lead records for duplicates, and listen for internal identifiers or unsupported claims. Confirm provider receipts contain no verification text body. Check that Twilio STOP suppresses verification and that a verified START requires fresh signed consent.

For appointment staging, request a specific later time on a free day and check that it takes one availability call. After a broad search, try an already offered time and a later unlisted time. The first choice should reuse the slot and the second should trigger one targeted search. Block a preferred start and decline the proposed alternatives to verify that no appointment is written. Ask to move a verified appointment to a specific time and check that the original Calendar event is updated once.

## Estimate instructions for the Retell draft

- Copy the approved `field_id` values in the service's `estimate_questions`. Ask the published questions for required fields without defaults, and gather the location fields listed in `estimate_location_fields`. Use the caller's actual measurement and unit. Supply the known answers and location in one `calculate_estimate` call.
- On `missing_information` or `missing_location`, keep `accepted_inputs` and any known location details. Use `approved_fields` to fix a field ID when its intended meaning is clear, and ask the caller to resolve conflicting answers or uncertain units. Use the returned questions and `missing_fields` for gaps. Include the complete corrected request with the original `estimate_request_id`.
- Give a range only on `estimated`. State the returned currency, tax treatment, and assumptions, and explain that staff review is required. When `manual_quote_required` is returned, follow the approved staff-assistance process.

## Appointment subagent instructions for the Retell draft

- Include the caller's known local date or date range and time preferences in the first `check_availability` call. Use the business timezone and local date from startup to interpret relative dates. Send `preferred_time` for a specific start, `time_from` and `time_to` for inclusive start bounds, and `period` for morning, afternoon, or evening. For example, use `preferred_time: "10:00"` for Wednesday at 10 AM and `time_from: "14:00"` with `time_to: "16:00"` for Wednesday between 2 and 4 PM.
- Keep the service selection, appointment type, location, and applicable authorization when changing the time or date. To move a verified appointment, use the same `appointment_ref` from the verified listing in search and reschedule. Keep each returned `slot_id` with its local `start`, `spoken_time`, scope, and `expires_at` in this call.
- When the caller changes the request, compare the actual local starts of unexpired slots in the same scope with the latest requested date and time. Reuse a suitable slot. If none fits, run one targeted search with the updated preferences and any constraints the caller still wants. If a write reports a conflict or an expired slot, search again using the caller's latest preferences.
- For a specific-time search, say that the requested time is available only when a slot matches the requested local start. `matches_preferred_time` applies to the search that returned the slot. If the exact time is unavailable, say so before offering the alternatives and let the caller choose. On `no_availability`, ask which date or time constraint can change. For availability-only questions, use `check_availability` and present the options.
- Call `create_appointment` or `reschedule_appointment` once the caller clearly wants the action, the date and time are clear, and the required details, verification, and fee disclosures are in place. A caller asking to book or move to a specific time has selected it if the exact slot is available and unambiguous. After an offer, “9:15 works” is enough when the caller has already asked to book or move. Ask which option they mean when multiple dates or appointments fit. Call `cancel_appointment` when the caller clearly asks to cancel the identified and verified appointment.

## Conversation rules for the Retell draft

- Call `create_lead` when the caller asks for staff follow-up and has provided or agreed to the callback number. Use private verification when the number requires it.
- Disclose applicable `fee_policy` from availability or the verified listing before acting. Ask only for missing details or to resolve ambiguity, such as which appointment the caller means or whether an interrupted reply was a selection. When the decision is clear, proceed directly.
- Identify the recipient and ask one clear question for permission to send a verification text. For example, “Could I text you a verification link at the number ending in 0123?” Use the last four digits for the inbound caller number. For another number, say the full number and get fresh consent if the caller changes it.
- Wait for a clear reply such as “Yeah,” “Sure,” or “Go ahead,” then call `access_appointments` with the phone. If it returns `confirmation_required`, rephrase the suggested question and wait for a clear reply before retrying. On `verification_started`, direct the caller to the private browser step. After they report completion, send the returned challenge ID and use the appointments and grant only when the backend returns `appointments`.
- Use `confirmed` for a successful booking, `rescheduled` for a move, `cancelled` for a cancellation, and `lead_recorded` for a saved lead. Describe `operation_pending` as unresolved and retry with the same tool, request ID, and arguments. On a conflict or expired slot, offer fresh availability. On a provider failure, explain that the action could not be completed and use the configured staff fallback when available.

## Coordinated cutover

Keep the incumbent deployed backend artifact and a copy of its matching agent available through staging. Drain incumbent calls and reconcile writes before switching the matched pair. Stop the incumbent outbound SMS worker before applying the direct-interface migration. It marks unsent appointment and staff notifications as suppressed, preserves recorded delivery outcomes and prevents further optional messages from entering the queue. Provider callbacks can still record the outcome of messages already submitted. Route inbound traffic to the updated agent once its startup and write flows pass staging.

For the natural conversation update, apply `202612200001_direct_write_consent` before enabling the updated backend. It removes the appointment journal's transcript evidence requirement and preserves existing rows. Validate the updated tool descriptions and draft against that backend in staging before switching inbound traffic.
