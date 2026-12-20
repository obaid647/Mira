# Mira API

Open [/docs](/docs) or [/openapi.json](/openapi.json) for schemas and signed request examples. Use the [management API](multi-tenancy.md) for tenant, credential, routing, and Calendar administration, and the [private CLI](configuration-import.md) for approved configuration.

## Retell tools

All eight routes accept a POST under /api/retell/. Send the tenant tools key as x-api-key and a fresh x-retell-signature over the exact body. Retell sends the underscored tool name, the signed call, and args. A signed inbound phone call must identify the tenant's registered called number, agent, and tools key. A web call uses the registered agent and key. The backend assigns business identity.

| Route | Required context and behavior |
|---|---|
| get-business-information | Send empty arguments at startup. For details, send an approved fact selector, a specific question, a service selection, or the scope and location for a coverage decision. |
| calculate-estimate | Supply service IDs or one service query, applicable location, raw input values and units, and a stable estimate_request_id. |
| check-availability | Provide a service selection, optional appointment type and location, or an appointment_ref for a move. Supply one local date, both dates of an inclusive range, or omit dates for the earliest options. |
| access-appointments | Send a consented phone, then the browser-confirmed challenge_id. Send authorization and after for later pages. |
| create-appointment | Submit slot_id, customer_name, customer_phone and request_id after confirmation. Include estimate_id and authorization when the policy requires them. |
| reschedule-appointment | Submit the appointment_ref, replacement slot_id and request_id after confirmation. |
| cancel-appointment | Submit the appointment_ref and request_id after confirmation. |
| create-lead | Submit the approved phone, short problem_description, and request_id after confirmation. Optional arguments include customer name, service location, verified service IDs and a verification grant. |

Startup returns public contacts, local hours, capability flags and offered services with approved required estimate questions. If services_truncated is true, use the appropriate tool to resolve the caller's wording. Service selectors are mutually exclusive. IDs must belong to active services in the current publication. Unknown or inactive IDs return SERVICE_NOT_FOUND. An empty list for a weekday denotes closure, while an absent weekday indicates unknown hours.

Coverage uses country, region, city and postal code as applicable. Canadian province and territory names are equivalent to their standard abbreviations. Ask for the fields returned by missing_location. Use the unsupported_location or coverage_conflict outcome as returned. Availability retains the confirmed location on the slot and loads the original location from the appointment on a move.

## Estimates and writes

Estimates use exact backend arithmetic. Send numeric answers as decimal strings with the caller's unit, booleans as JSON booleans, and explicitly unknown values as null. Follow the approved questions in missing_information. An estimated result includes the range, currency, tax status and assumptions. The range is preliminary and requires staff review. Pricing contexts and coverage evidence are managed inside Mira.

Availability returns up to three expiring slot IDs and local display times. For updates, appointment_ref contains appointment_id, revision and authorization from the verified listing. Reconfirm after a change or interruption. Review the [exact confirmation wording](retell-agent-prompt.md) for each direct action. A confirmation_required response supplies a question to repeat. Declined actions require no tool request.

Retry the same tool with the same identifier and exact arguments. A changed persisted request returns HTTP 409 IDEMPOTENCY_CONFLICT. If Calendar may have acted, the original request recovers by checking provider state. operation_pending means the outcome remains unverified. Use a new request ID for a new confirmed action. See [booking recovery](booking-recovery.md).

## Private verification and webhooks

Before sending the phone, ask “May I send a verification text to the number ending in XXXX?” and wait for an explicit yes. The first call returns a neutral verification_started response with a challenge_id. The browser link expires in five minutes. The second call supplies the challenge_id after browser confirmation and returns the first page with authorization and expires_at. Grants last ten minutes and bind to the tenant, call, customer and permitted actions. Copy next_cursor to after when requesting another page.

The signed Retell lifecycle webhook remains at /api/webhooks/retell. The signed Twilio inbound and status webhooks remain under /api/webhooks/twilio. Outbound SMS is limited to verification. The delivery record stores provider metadata without the private link or text body.
