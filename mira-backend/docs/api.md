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
| create-appointment | Submit `slot_id`, `customer_name`, `customer_phone` and `request_id` once the caller clearly intends to book the selected slot. Include `estimate_id` and `authorization` when policy requires them. |
| reschedule-appointment | Submit `appointment_ref`, the replacement `slot_id` and `request_id` once the caller clearly intends to move that appointment to the new time. |
| cancel-appointment | Submit `appointment_ref` and `request_id` once the caller clearly requests cancellation of that appointment. |
| create-lead | Submit the approved phone, short `problem_description` and `request_id` once the caller clearly requests staff follow-up. Optional arguments include customer name, service location, verified service IDs and a verification grant. |

Startup returns public contacts, local hours, capability flags and offered services with approved required estimate questions. If services_truncated is true, use the appropriate tool to resolve the caller's wording. Service selectors are mutually exclusive. IDs must belong to active services in the current publication. Unknown or inactive IDs return SERVICE_NOT_FOUND. An empty list for a weekday denotes closure, while an absent weekday indicates unknown hours.

Coverage uses country, region, city and postal code as applicable. Canadian province and territory names are equivalent to their standard abbreviations. Ask for the fields returned by missing_location. Use the unsupported_location or coverage_conflict outcome as returned. Availability retains the confirmed location on the slot and loads the original location from the appointment on a move.

## Estimates and writes

Estimates use exact backend arithmetic. Send numeric answers as decimal strings with the caller's unit, booleans as JSON booleans, and explicitly unknown values as null. Follow the approved questions in missing_information. An estimated result includes the range, currency, tax status and assumptions. The range is preliminary and requires staff review. Pricing contexts and coverage evidence are managed inside Mira.

Availability returns up to three expiring slot IDs and local display times. For a move or cancellation, use the `appointment_id`, `revision` and `authorization` from the verified listing. Retell interprets intent from the conversation. Selecting a time after requesting a booking is enough to proceed when the required details are known. Use only `check_availability` if the caller just asks which appointment times are open. Ask for clarification if the action, appointment or time is ambiguous. [Retell setup guide](retell-setup.md)

Report a booking on `confirmed`, a move on `rescheduled`, a cancellation on `cancelled`, and a saved lead on `lead_recorded`. Successful appointment results reflect verified Calendar state and a committed database change. `booking_conflict` means the requested time is no longer usable. `provider_unavailable` means the provider could not complete or validate the operation. `operation_pending` means the outcome remains unverified.

Retry the same tool with the original `request_id` and identical arguments. A changed payload for a persisted request or an identical active or completed write under a new ID in the same call returns HTTP 409 `IDEMPOTENCY_CONFLICT`. Use a new ID for a new or corrected action. If Calendar may have acted, Mira checks provider state on retry. [Booking recovery](booking-recovery.md)

## Private verification and webhooks

Before sending the phone, ask “May I send a verification text to the number ending in XXXX?” and wait for an explicit yes. `access_appointments` checks the signed transcript for SMS consent and returns `confirmation_required` with the question when consent is missing. With consent it returns a neutral `verification_started` response with a `challenge_id`. The browser link expires in five minutes. Send the `challenge_id` after browser confirmation to retrieve the first page and its `authorization` and `expires_at` fields. Grants last ten minutes and bind to the tenant, call, customer and permitted actions. Copy `next_cursor` to `after` when requesting another page.

The signed Retell lifecycle webhook remains at /api/webhooks/retell. The signed Twilio inbound and status webhooks remain under /api/webhooks/twilio. Outbound SMS is limited to verification. The delivery record stores provider metadata without the private link or text body.
