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
| `/get-business-information` | Empty args. Loads the current approved version and returns public facts, local time, and effective capabilities. |
| `/get-services` | `service_query`. Returns a single supported service or a verification status with candidates when ambiguous. Direct-booking duration is nullable. |
| `/check-availability` | Verified `service_id`, local `date`, and optional `period`. Returns up to three exact slot start/end times for a supported direct booking. |
| `/create-appointment` | Verified `service_id`, customer name, phone, service address, exact slot start with offset, problem description, and optional `sms_consent`. The backend assigns the durable booking ID. |
| `/create-lead` | `service_requested`, `notes`, `lead_request_id`, and optional caller number, customer name, and urgency. Reuse the same ID and arguments when retrying a lead. |

The signed agent, called number, and tools key must agree on the tenant. Tool arguments omit tenant identity. Use the startup tool again after `BUSINESS_CONTEXT_REQUIRED`. Unpublished configurations return `BUSINESS_CONFIGURATION_UNPUBLISHED`. Unsupported workflow actions may return `CAPABILITY_UNAVAILABLE`. Errors include a code, a caller-safe message, and a request ID.

Booking confirmations require explicit SMS consent and are dispatched after call completion when notifications are enabled. A successful booking response confirms the appointment. The signed lifecycle webhook at `POST /api/webhooks/retell` records call events through the tenant routing check.
