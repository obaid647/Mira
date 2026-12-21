# Mira API

Open [/docs](/docs) or [/openapi.json](/openapi.json) for schemas and signed request examples. Use the [management API](multi-tenancy.md) for tenant, credential, routing, and Calendar administration, and the [private CLI](configuration-import.md) for approved configuration.

## Retell tools

All eight routes accept a POST under /api/retell/. Send the tenant tools key as x-api-key and a fresh x-retell-signature over the exact body. Retell sends the underscored tool name, the signed call, and args. A signed inbound phone call must identify the tenant's registered called number, agent, and tools key. A web call uses the registered agent and key. The backend assigns business identity.

| Route | Required context and behavior |
|---|---|
| get-business-information | Send empty arguments at startup. For details, send an approved fact selector, a specific question, a service selection, or the scope and location for a coverage decision. |
| calculate-estimate | Supply service IDs or one service query, applicable location, raw input values and units, and a stable estimate_request_id. |
| check-availability | Provide a service selection with applicable appointment type and location, or an `appointment_ref` for a move. Search one local date, an inclusive date range, or the booking window using optional start-time preferences. |
| access-appointments | Send a consented phone, then the browser-confirmed challenge_id. Send authorization and after for later pages. |
| create-appointment | Submit `slot_id`, `customer_name`, `customer_phone` and `request_id` once the caller clearly intends to book the selected slot. Include `estimate_id` and `authorization` when policy requires them. |
| reschedule-appointment | Submit `appointment_ref`, the replacement `slot_id` and `request_id` once the caller clearly intends to move that appointment to the new time. |
| cancel-appointment | Submit `appointment_ref` and `request_id` once the caller clearly requests cancellation of that appointment. |
| create-lead | Submit the approved phone, short `problem_description` and `request_id` once the caller clearly requests staff follow-up. Optional arguments include customer name, service location, verified service IDs and a verification grant. |

Startup returns public contacts, local hours, capability flags and offered services. Eligible services include `estimate_questions` with approved IDs, labels, questions, input types, canonical units, allowed values, and required/default flags. `estimate_location_fields` lists location keys to collect before calculating. If `services_truncated` is true and the requested service is missing, use `get_business_information` with a service selection to retrieve its published fields. Service selectors are mutually exclusive. IDs must belong to active services in the current publication. Unknown or inactive selected service IDs return `SERVICE_NOT_FOUND`. An empty list for a weekday denotes closure, while an absent weekday indicates unknown hours.

Coverage uses country, region, city and postal code as applicable. Canadian province and territory names are equivalent to their standard abbreviations. Ask for the fields returned by missing_location. Use the unsupported_location or coverage_conflict outcome as returned. Availability retains the confirmed location on the slot and loads the original location from the appointment on a move.

## Appointment availability

Use `date` for one local date or `date_from` and `date_to` for an inclusive range. Omit the dates to search from today through the business's booking horizon. Enter time preferences as 24-hour `HH:mm` in the business timezone. Each bound applies to the start time on each searched date. The appointment can end after `time_to` if it still fits operating hours and buffer rules.

| Caller request | Time arguments |
|---|---|
| Wednesday at 10 AM | `preferred_time: "10:00"` |
| Wednesday after 11 AM | `time_from: "11:00"` |
| Wednesday before 3 PM | `time_to: "15:00"` |
| Wednesday between 2 and 4 PM | `time_from: "14:00"`, `time_to: "16:00"` |
| Wednesday afternoon | `period: "afternoon"` |

Bounds are inclusive and combine with `period`. Morning starts at `00:00`, afternoon at `12:00`, and evening at `17:00`. The default `any` covers the full day. Malformed times, reversed bounds, and bounds that have no overlap with `period` return HTTP 400 `INVALID_REQUEST`.

The response contains up to three slots. With `preferred_time`, exact local starts come first, followed by alternatives ranked by the absolute difference in local clock minutes. Equal distances use chronological order. If the preferred time falls outside the allowed bounds or period, all returned slots are alternatives. Each slot includes `matches_preferred_time` for a preferred-time search. Without a preferred time, slots are returned in chronological order. An empty result has status `no_availability`.

Each available slot carries a `slot_id`, local start and end timestamps, and `spoken_time`. The result's `expires_at` applies to all returned IDs. Reuse an unexpired ID for the same call and appointment scope when its local start meets the caller's latest request. Appointment writes revalidate the selected slot. For a move or cancellation, use the `appointment_id`, `revision` and `authorization` from the verified listing. [Retell setup guide](retell-setup.md)

## Estimates and writes

Estimates use exact backend arithmetic. Copy the approved field IDs. Send decimal quantities as strings with the caller's actual unit, booleans as JSON booleans, and explicitly unknown values as `null`. For multiple services, include `service_id` on every input row. Mira accepts unambiguous matches to approved IDs and labels. Equivalent names or symbols, such as `ft²` for a configured square-foot field, map to the approved unit ID at a 1:1 ratio.

Send the location fields listed at startup with the first calculation. A partial location is valid input, and `missing_location` identifies the keys still needed from the caller. `missing_information` lists field problems such as unknown IDs, ambiguous matches, invalid units, and conflicting duplicates. Both responses include `approved_fields` grouped by service and `accepted_inputs` containing the caller answers already validated. An issue can identify the original input row and field using zero-based indices. A `missing_location` response can also include field issues so both can be corrected together.

For a correction, keep the valid answers and known location, replace the unresolved entries, and resend the full request with the same `estimate_request_id`. Ask the caller when their intended field, measurement, or location is unclear. After an `estimated` result, use the same ID to retry the same request and a new ID for changed details. HTTP 400 indicates malformed input. A successful estimate includes the range, currency, tax status and assumptions. The range is preliminary and requires staff review. Mira manages pricing contexts and coverage evidence internally.

Retell interprets intent from the conversation. Selecting a time after requesting a booking is enough to proceed when the required details are known. Use only `check_availability` if the caller just asks which appointment times are open. Ask for clarification if the action, appointment or time is ambiguous.

Report a booking on `confirmed`, a move on `rescheduled`, a cancellation on `cancelled`, and a saved lead on `lead_recorded`. Successful appointment results reflect verified Calendar state and a committed database change. `booking_conflict` means the requested time is no longer usable. `provider_unavailable` means the provider could not complete or validate the operation. `operation_pending` means the outcome remains unverified.

Retry the same tool with the original `request_id` and identical arguments. A changed payload for a persisted request or an identical active or completed write under a new ID in the same call returns HTTP 409 `IDEMPOTENCY_CONFLICT`. Use a new ID for a new or corrected action. If Calendar may have acted, Mira checks provider state on retry. [Booking recovery](booking-recovery.md)

## Private verification and webhooks

1. Identify the phone number and ask permission to send a verification text. For example, “Can I text a verification link to the number ending in 0123?” The last four digits identify the number the caller is calling from. Name the full number for a different recipient and ask again if the caller changes numbers. Wait for a direct, clear affirmative such as “Sure,” “Go ahead,” or “Yes, please.”
2. Call `access_appointments` with `phone`. The backend checks the last exchange in the signed transcript. With consent it returns a neutral `verification_started` response with a `challenge_id`. If it returns `confirmation_required`, use the suggested `question` to obtain fresh consent before retrying.
3. Once the caller reports completing the private browser step, call `access_appointments` with `challenge_id`. The backend checks browser completion before returning the first page and its `authorization` and `expires_at` fields. An unknown, expired, or uncompleted challenge returns `invalid_verification`.

Successful first-page access takes two tool calls. The browser link expires in five minutes. Grants last ten minutes and bind to the tenant, call, customer and permitted actions. Copy `next_cursor` to `after` when requesting another page with the grant.

The signed Retell lifecycle webhook remains at /api/webhooks/retell. The signed Twilio inbound and status webhooks remain under /api/webhooks/twilio. Outbound SMS is limited to verification. The delivery record stores provider metadata without the private link or text body.
