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
| `/get-business-information` | Use empty args to start or refresh the call. After startup, request a `fact` of `hours`, `public_contact`, `marketing_email`, `timezone`, `appointment_types`, or `coverage_summary`. A fact response contains `value` and its sources. |
| `/get-services` | `service_query`. Returns `supported`, `partial`, `ambiguous`, `unsupported`, or `unavailable` with verified `matches`, competing `candidates`, and `unresolved` parts. Each match includes `service_id` and a nullable direct-booking duration. |
| `/get-service-details` | `service_ids` and optional `field` of `description`, `inclusions`, `exclusions`, or `restrictions`. Returns approved fields per service. A missing field has a null value. |
| `/search-business-knowledge` | `question` and optional `service_ids`. Returns approved answers and DOCX sources for a matching question or approved variant. Check each result for `verified`, `missing`, or `conflict`. `unavailable` means the publication has no eligible FAQs. |
| `/verify-service-area` | `service_ids`, two-letter `country`, and optional `region`, `city`, and `postal_code`. Returns a result per service, any needed location fields, and a five-minute `area_token` with `expires_at` when every service is covered. |
| `/log-knowledge-gap` | `reason` of `missing`, `conflict`, `unavailable`, or `unsupported`, optional `service_id`, and a short `question_summary` with caller details removed. Retries are deduplicated. The result acknowledges the internal gap record. |
| `/check-availability` | Verified `service_id`, local `date`, and optional `period`. Returns up to three exact slot start/end times for a supported direct booking. |
| `/create-appointment` | Verified `service_id`, customer name, phone, service address, exact slot start with offset, problem description, and optional `sms_consent`. The backend assigns the durable booking ID. |
| `/create-lead` | `service_requested`, `notes`, `lead_request_id`, and optional caller number, customer name, and urgency. Reuse the same ID and arguments when retrying a lead. |

The signed agent, called number, and tools key must agree on the tenant. Tool arguments omit tenant identity. Use the startup tool again after `BUSINESS_CONTEXT_REQUIRED`. Unpublished configurations return `BUSINESS_CONFIGURATION_UNPUBLISHED`. Unsupported workflow actions may return `CAPABILITY_UNAVAILABLE`. Errors include a code, a caller-safe message, and a request ID.

Verified tool responses include `configuration_version_id`, nullable `knowledge_version`, and `is_sample_data`. Use `service_id` values from `matches` when passing a service to another tool. Service lists accept up to eight distinct IDs. Missing or cross-tenant service IDs return `SERVICE_NOT_FOUND`. An empty interval list for a day records a closure. An absent day means its hours are unknown.

Service area verification uses only the supplied city, region, and postal code. If it returns `ambiguous`, use `missing_fields` to ask for details. Area tokens bind the approved coverage to the current call, publication, service scope, and location. Refresh the verification after a change. A publish or rollback expires tokens issued under the previous publication. Existing booking eligibility still applies.

Booking confirmations require explicit SMS consent and are dispatched after call completion when notifications are enabled. A successful booking response confirms the appointment. The signed lifecycle webhook at `POST /api/webhooks/retell` records call events through the tenant routing check.
