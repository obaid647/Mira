# Mira API

Open `/docs` or `/openapi.json` for the canonical contract. `/health` checks the process and `/ready` checks database connectivity. Business provisioning, credentials, routing, and calendar administration use the [operator and management APIs](multi-tenancy.md). Use the [private CLI](configuration-import.md) for document ingestion and publication.

## Retell tools

Send `POST` requests with `x-api-key` (the tenant's tools key) and `x-retell-signature` (a fresh signature for the exact body). Retell sends the tool name with underscores, the verified call context, and tool arguments. The route uses hyphens. Use `call.call_type=phone_call` with the inbound `to_number` for telephone calls. A signed web call uses the agent mapping.

```json
{
  "name": "get_business_information",
  "call": {
    "call_id": "RETELL_CALL_ID",
    "agent_id": "RETELL_AGENT_ID",
    "call_type": "phone_call",
    "direction": "inbound",
    "to_number": "+15195550100"
  },
  "args": {}
}
```

| Route under `/api/retell` | Arguments and result |
|---|---|
| `/get-business-information` | Use empty args to start or refresh. Select an approved structured `fact` after startup. |
| `/resolve-service-request` | Send `purpose` and exactly one of `service_query` or verified `service_ids`. Use IDs for coverage, estimates, bookings, or information with `detail_field`. Include structured `location` when coverage applies. |
| `/search-business-knowledge` | Send a specific `question` and optional verified service IDs. Returns approved scoped answers and records missing, conflicting or unavailable answers. |
| `/calculate-estimate` | Submit the pricing context ID, complete service IDs, stable estimate request ID, approved input answers and any required area evidence. |
| `/check-availability` | Supply the complete service scope, optional type and local date or range, and required location evidence. For a move, include the authorized appointment ID and grant. |
| `/access-appointments` | Use `{phone}`, `{challenge_id, include_appointments}` or `{authorization, after?}`. See private verification below. |
| `/prepare-action` | Supply a stable request ID and the applicable slot, contact or verified appointment. Optional `routine_intents` are recorded once for the proposal. Use `WITHDRAW` for refusal or changed details. |
| `/commit-action` | Send only `action_token` after the complete prepared readback and a direct affirmative reply. Mira derives the action kind from the stored proposal. |
| `/get-action-status` | Supply the original action token to recover an uncertain result. |
| `/handle-call-policy` | Supply a request ID and live intents for marketing, corrections, safety, complaints or transfer. Repeat the same ID and intents after the caller answers any returned confirmation question. |
| `/record-sms-opt-out` | Supply `purpose` of `all`, `appointment_updates` or `reminders`, with authorization when needed. Repeat after the caller explicitly answers the returned question. |

The signed agent, called number, and tools key must agree on the tenant. Tool arguments omit tenant identity. Use the startup tool again after `BUSINESS_CONTEXT_REQUIRED`. Unpublished configurations return `BUSINESS_CONFIGURATION_UNPUBLISHED`. Unsupported workflow actions may return `CAPABILITY_UNAVAILABLE`. Errors include a code, a caller-safe message, and a request ID.

Prepared appointment and staff actions return `confirmation_required` with the existing token when the conversation needs another complete readback and reply. A `withdrawn` token cannot execute. Corrected proposals require a new `request_id` and confirmation. A completed action returns its durable result on retry. Logs correlate confirmation failures with `x-request-id` using fixed reason codes.

Business facts and service resolution include `configuration_version_id`, nullable `knowledge_version`, and `is_sample_data`. Use `service_id` values from `matches` when passing a service to another tool. Service lists accept up to eight distinct IDs. Missing or cross-tenant service IDs return `SERVICE_NOT_FOUND`. An empty interval list for a day records a closure. An absent day means its hours are unknown.

`resolve_service_request` accepts `purpose` of `information`, `coverage`, `estimate` or `booking`. Use `service_query` to identify the requested work. For a confirmed scope, reuse `service_ids` from `matches`. Every supplied ID must be offered in the current business publication. Any unknown, inactive, removed, or cross-tenant ID returns HTTP 404 `SERVICE_NOT_FOUND` for the entire request. Set `detail_field` to `description`, `inclusions`, `exclusions`, `restrictions` or `all` to request details. The `details`, `coverage` and `pricing` sections report independent statuses. Clarify alternatives or partial scope before estimating or booking.

Service area verification uses the supplied country, city, region, and postal code. Canadian province and territory names and their standard two-letter codes are equivalent. Location matching normalizes case and spacing. On `missing_location` or `ambiguous` with missing fields, ask for the listed fields. Copy `coverage.service_area` after a supported result. The coverage section includes `expires_at` separately. Area tokens bind the approved coverage to the current call, publication, service scope, and normalized location. Refresh the verification after a location or scope change, a publication change, or expiration.

### Private appointment verification

Check `capabilities.customer_verification` on startup. `access_appointments({phone})` returns `missing_information` with the exact consent question in `reason` until consent is recorded. `verification_started` supplies a challenge ID and is neutral about SMS delivery and customer records. Send the confirmed customer to the SMS link. The browser opens `GET /appointment-verification` and submits the private `challenge_id` and `token` to `POST /appointment-verification` only when the customer presses Confirm verification. The link expires after five minutes, and the browser receives only the confirmation result.

After the caller confirms the browser step, send the challenge ID with `include_appointments: true` for the first page or `false` for a grant-only `verified` response. Both carry the call-scoped `authorization` and `expires_at`. Use `{authorization, after}` for pagination, copying `next_cursor` to `after`. Each page contains up to ten upcoming appointments with display details and the original service IDs needed for rescheduling. The grant lasts ten minutes. Offer enabled staff assistance if the caller cannot complete verification.

Appointment updates require explicit SMS consent. Updates become eligible once the call ends or ten minutes after commit. The signed lifecycle webhook at `POST /api/webhooks/retell` records call events through the tenant routing check. Twilio delivers signed form posts to `/api/webhooks/twilio/inbound` and `/api/webhooks/twilio/status`. Provider acceptance and delivery are separate outcomes.

Example arguments for preparing a confirmed staff handoff

```json
{
  "action": "REQUEST_STAFF_FOLLOWUP",
  "request_id": "callback-1",
  "reason": "final_quote",
  "problem_description": "Caller requests staff review of the proposed work.",
  "service_ids": ["VERIFIED_SERVICE_ID"]
}
```

Use the returned question and follow-up token. A callback to the signed inbound number requires explicit confirmation. A different number or a browser call requires a private verification grant before a callback can be offered. Staff can review a case that has no authorized callback number. HTTP 409 `SOLICITATION_RESTRICTED` blocks customer mutations until the caller confirms legitimate intent.

See [Retell appointment instructions](retell-setup.md#shared-appointment-instructions) and [booking recovery](booking-recovery.md) for appointment confirmation and recovery.

## Non-binding estimates

Call `resolve_service_request` with `purpose` set to `estimate` and the verified IDs for the complete scope. Use `service_query` when the work still needs to be identified. Include the confirmed structured location if coverage applies. Once the scope and coverage qualify, use the returned `pricing` section and pass any `coverage.service_area` to `calculate_estimate`.

Example arguments for `resolve_service_request`

```json
{
  "purpose": "estimate",
  "service_ids": ["VERIFIED_SERVICE_ID"]
}
```

The `requirements_available` response carries `pricing_context_id`, `expires_at`, and `services` with approved fields and questions. It also identifies the approved version, publication revision, workbook hash, and source rows. Contexts expire within five minutes, at the start of the next local pricing date, or when their service-area proof expires, whichever comes first.

Example arguments for `calculate_estimate` using fictional sandbox data

```json
{
  "pricing_context_id": "00000000-0000-4000-8000-000000000001",
  "service_ids": ["VERIFIED_SERVICE_ID"],
  "estimate_request_id": "estimate:1",
  "inputs": [{
    "service_id": "VERIFIED_SERVICE_ID",
    "fields": [{ "field_id": "quantity", "value": "1.5", "unit": "hour" }]
  }]
}
```

Use a decimal string for numeric quantities, a JSON boolean for yes or no, and an approved enum string for choices. Omit unanswered fields to use an approved default where one exists. Use `null` for an explicitly unknown answer so it cannot use a default. Send an empty `inputs` array when the requirements contain no fields.

A successful response has this shape. Amounts are fictional.

```json
{
  "success": true,
  "status": "estimated",
  "is_sample_data": true,
  "configuration_version_id": "00000000-0000-4000-8000-000000000002",
  "configuration_version": "sandbox-v1",
  "publication_revision": 1,
  "workbook_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "estimate_id": "00000000-0000-4000-8000-000000000003",
  "total_low": "7650",
  "total_high": "9150",
  "currency": "JPY",
  "tax_status": "included",
  "non_binding": true,
  "requires_staff_review": true,
  "assumptions": []
}
```

| Outcome | Caller-facing action |
|---|---|
| `missing_information` | Ask the returned approved questions for the listed fields. Correct the input or unit with the caller before retrying. |
| `stale_context` or HTTP 409 `BUSINESS_CONTEXT_REQUIRED` | Refresh startup, service verification, area evidence if required, and pricing requirements. Use a new request ID for the new context. |
| `service_area_verification_required` | Verify the exact scope and confirmed location. Offer staff assistance if coverage cannot be verified. |
| `ambiguous_service` or `unsupported_service` | Clarify the requested scope or offer staff assistance. |
| `manual_quote_required`, `estimates_disabled`, `pricing_configuration_conflict`, or `configuration_unavailable` | Offer staff assistance without stating a numeric estimate. |

Use the same request ID and arguments when retrying after an uncertain response. An identical request within a current context returns the stored estimate. A changed payload using an already committed request ID returns HTTP 409 `IDEMPOTENCY_CONFLICT`. Use a new request ID for a corrected quantity, and refresh requirements if the scope or location changes. The estimate ID is tenant-scoped for future staff follow-up. Phase 3 returns the range only after the estimate and its complete line items are committed.
