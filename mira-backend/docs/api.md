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
| `/get-business-information` | Use empty args to start or refresh the call. Approved facts include hours, public contact, timezone, appointment types, and coverage. Request `human_transfer` just before a live handoff and `marketing_email` only for confirmed solicitation. |
| `/get-services` | `service_query`. Returns `supported`, `partial`, `ambiguous`, `unsupported`, or `unavailable` with verified `matches`, competing `candidates`, and `unresolved` parts. Each match includes `service_id` and a nullable direct-booking duration. |
| `/get-service-details` | `service_ids` and optional `field` of `description`, `inclusions`, `exclusions`, or `restrictions`. Returns approved fields per service. A missing field has a null value. |
| `/search-business-knowledge` | `question` and optional `service_ids`. Returns approved answers and DOCX sources for a matching question or approved variant. Check each result for `verified`, `missing`, or `conflict`. `unavailable` means the publication has no eligible FAQs. |
| `/verify-service-area` | `service_ids`, two-letter `country`, and optional `region`, `city`, and `postal_code`. Returns a result per service, any needed location fields, and a five-minute `area_token` with `expires_at` when every service is covered. |
| `/log-knowledge-gap` | `reason` of `missing`, `conflict`, `unavailable`, or `unsupported`, optional `service_id`, and a short `question_summary` with caller details removed. Retries are deduplicated. The result acknowledges the internal gap record. |
| `/get-pricing-requirements` | The verified `service_query` and complete set of `service_ids`, plus `service_area` evidence when required. Returns approved questions, field constraints, source metadata, and a short-lived context when eligible. |
| `/calculate-estimate` | `pricing_context_id`, matching `service_ids`, `estimate_request_id`, approved field answers in `inputs`, and required service-area evidence. Returns a preliminary range when the entire project can be priced. |
| `/check-availability` | Complete `service_ids`, optional `appointment_type_id`, date or inclusive date range, period, location and area evidence. A replacement search also takes the verified authorization and appointment ID. Returns up to three expiring slot IDs. |
| `/prepare-action` | Use a stable `request_id` for the proposal. For booking, provide the slot and contact. For changes, provide authorization, the appointment ID, and a replacement slot for a move. When present, ask each optional `sms_questions` question separately in order. Then ask `question` verbatim. Use `WITHDRAW` when the caller refuses the action or changes its details. |
| `/create-appointment`, `/reschedule-appointment`, `/cancel-appointment` | Each accepts only the matching `action_token`. The signed Retell transcript must contain a complete readback after preparation, followed directly by the caller's affirmative reply. |
| `/start-appointment-verification`, `/verify-appointment-customer` | Supply `phone` and confirm the returned consent question. After the customer confirms the private SMS link, submit only `challenge_id` to retrieve the scoped `authorization`. |
| `/lookup-appointment` | A scoped `authorization` returns up to ten upcoming records. Pass `next_cursor` as `after` for the next page. |
| `/get-action-status` | Pass the original token to retrieve the durable appointment, lead, or follow-up outcome. Uncertain appointment actions are reconciled against the owned calendar event. |
| `/create-lead` | Accepts the token returned for a `CREATE_LEAD` prepared action. Report a saved lead only for `lead_recorded`. |
| `/request-crew-followup` | Accepts the token returned for a `REQUEST_STAFF_FOLLOWUP` prepared action. `followup_recorded` includes task status, callback availability, queue status, and notification outcomes. |
| `/log-call-classification` | Supply `request_id` and one or more `intents`. If confirmation is requested, ask the returned question and retry with the same arguments after the caller answers. Use a new request ID for a correction. |
| `/record-sms-opt-out` | Supply `purpose` of `all`, `appointment_updates`, or `reminders`, with an authorization when needed. Ask the returned question and repeat the tool call after an explicit answer. |

The signed agent, called number, and tools key must agree on the tenant. Tool arguments omit tenant identity. Use the startup tool again after `BUSINESS_CONTEXT_REQUIRED`. Unpublished configurations return `BUSINESS_CONFIGURATION_UNPUBLISHED`. Unsupported workflow actions may return `CAPABILITY_UNAVAILABLE`. Errors include a code, a caller-safe message, and a request ID.

Prepared appointment and staff actions return `confirmation_required` with the existing token when the conversation needs another complete readback and reply. A `withdrawn` token cannot execute. Corrected proposals require a new `request_id` and confirmation. A completed action returns its durable result on retry. Logs correlate confirmation failures with `x-request-id` using fixed reason codes.

Verified tool responses include `configuration_version_id`, nullable `knowledge_version`, and `is_sample_data`. Use `service_id` values from `matches` when passing a service to another tool. Service lists accept up to eight distinct IDs. Missing or cross-tenant service IDs return `SERVICE_NOT_FOUND`. An empty interval list for a day records a closure. An absent day means its hours are unknown.

Service area verification uses the supplied country, city, region, and postal code. Canadian province and territory names and their standard two-letter codes are equivalent. Location matching normalizes case and spacing. If it returns `ambiguous`, use `missing_fields` to ask for details. Area tokens bind the approved coverage to the current call, publication, service scope, and normalized location. Refresh the verification after a location or scope change, a publication change, or expiration.

### Private appointment verification

Check `capabilities.customer_verification` on startup. `start_appointment_verification` returns `missing_information` with the exact consent question in `reason` until consent is recorded. `verification_started` supplies a challenge ID and is neutral about SMS delivery and customer records. Send the confirmed customer to the SMS link. The browser opens `GET /appointment-verification` and submits the private `challenge_id` and `token` to `POST /appointment-verification` only when the customer presses Confirm verification. The link expires after five minutes, and the browser receives only the confirmation result.

After the browser confirms, the signed `verify_appointment_customer` call returns `verified`, `authorization` and `expires_at`. Its ten-minute grant belongs to the original live tenant call and can be retrieved again there until expiry. Keep it in tool context for lookup, booking when required, reschedule, or cancel. Use staff assistance when setup is unavailable, the customer is absent from the tenant's records, or the link cannot be confirmed. A tenant that allows bookings without verification can still book first-time callers.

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

Use `get_services` to confirm the entire requested scope. Copy the original query and the verified IDs into `get_pricing_requirements`. The backend re-verifies the complete match. If area checking is required, call `verify_service_area` for the complete scope first. Include the approved result’s `area_token` and the same location as `service_area: { "location": { ... }, "area_token": "..." }` in both pricing calls.

Example arguments for `get_pricing_requirements`

```json
{
  "service_query": "bike tune-up",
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
