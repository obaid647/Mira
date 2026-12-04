# Retell setup

Apply [tenant provisioning](multi-tenancy.md) and [publish an approved configuration](configuration-import.md) before enabling tools on a test agent.

1. Assign one agent to each tenant with the existing operator routing API. Configure its inbound number and dedicated tools key.
2. Run `npm run retell:schemas` from the backend directory. Paste the generated files in `docs/retell-functions/` into the corresponding functions. All agents share the same schemas.
3. Use `POST`, `Content-Type: application/json`, and static `x-api-key` set to that tenant's tools key. Turn **Payload: args only** off so Retell sends the signed `{name, call, args}` envelope. Use a 30-second timeout and start with automatic retries disabled.
4. Configure the signed lifecycle webhook at `/api/webhooks/retell`. Use the staging agent and number for verification.

| Retell function | Path |
|---|---|
| `get_business_information` | `/api/retell/get-business-information` |
| `get_services` | `/api/retell/get-services` |
| `check_availability` | `/api/retell/check-availability` |
| `create_appointment` | `/api/retell/create-appointment` |
| `create_lead` | `/api/retell/create-lead` |

## Startup context

Start each call with `get_business_information` and empty arguments. Use the returned business facts and capability flags. If the backend returns `BUSINESS_CONTEXT_REQUIRED`, refresh business information before continuing. Keep the script generic and use service IDs returned by `get_services`. Verify a direct booking is available for the matched service, copy the exact selected slot time, and confirm an appointment only after tool success. Use prices and descriptive knowledge only when supported by a later approved retrieval tool.

Use **Wait for Result** on function nodes and clear prior result variables before invoking a tool. Route HTTP and provider failures to a safe response. When a lead is permitted, assign its request ID once from the current call and reuse it on retry.

The server derives booking request IDs from the verified tenant, call, and persisted sequence. Retry with the same booking details. On an uncertain response, follow [booking recovery](booking-recovery.md). Ask for consent before setting `sms_consent=true`. The response confirms booking status and the notification workflow handles the text after the call ends.

Verify signed startup and matching on each staging number. For a sample tenant with direct booking enabled, verify availability, booking, and any consented notification against its own calendar. For an assessment-only tenant, verify the startup direct-booking capability is disabled. See [the canonical API](api.md).

### Service clarification

Map `service_candidates` to `candidates` from `get_services` and clear it along with the other service variables before every attempt. On `ambiguous`, candidates are configured `{id,name,description,active}` records, sorted by ID and deduplicated. Use their names and descriptions to ask the caller which service they mean, then call `get_services` again with the clarified request. Candidates may include inactive services; do not treat them as offers or select the first active candidate. On `unknown`, ask for more detail instead. Only `service_found=true` and `match_status=supported` authorize continuing with the returned `service.id`.

All other statuses return `candidates=[]`; a single inactive match remains `unsupported`. The backend matches reordered words and English word forms against the current Supabase catalog, but does not infer unseen synonyms or relationships. An underspecified request can therefore remain `unknown` until clarified. Negated mentions conservatively require clarification unless they are part of a literal configured symptom. Mira supplies clarification wording; no backend-generated question is returned.


## Webhooks and inbound Twilio routing

Set agent webhook URL to `<PUBLIC_ORIGIN>/api/webhooks/retell`; enable `call_started`, `call_ended`, `call_analyzed`. Retell retries unsuccessful lifecycle deliveries; this endpoint acknowledges only after a short durable database update. Summary normally arrives in `call_analyzed`.

Keep backend `STORE_TRANSCRIPTS=false` and `STORE_RECORDINGS=false`. Configure Retell's own storage settings separately: backend defaults do not change provider retention. Enabling either backend setting requires an explicit local configuration change.

For inbound voice, use [Retell's Twilio elastic SIP trunking instructions](https://docs.retellai.com/deploy/twilio): create the trunk, set origination to Retell's documented SIP URI, associate your Twilio number, import it in Retell, test the SIP connection, and assign the existing Conversation Flow Agent. Configure termination/credentials as required by Retell's import flow. The backend handles tools and webhooks; it does not proxy Twilio audio or provision phone numbers.
