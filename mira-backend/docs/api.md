# API examples

## Interactive testing

Start the backend and open [Swagger UI](http://localhost:3000/docs). It is available at `/docs` in all environments, with a downloadable OpenAPI 3.1 document at `/openapi.json`. Requests target the backend hosting the documentation.

1. Click **Authorize**, enter a business `tools` credential in `ApiKey` without a prefix, and authorize. You must re-enter it after reloading the page. Operator and calendar management credentials have different permissions; see [provisioning](multi-tenancy.md).
2. Expand `get-business-information`, click **Try it out**, check `business_id`, and click **Execute** to see the response and HTTP status.
3. Verify your requested service with `get-services`. Use its supported service ID and a future date within the booking window for `check-availability`.
4. Copy an exact `available_slots[].start` into `create-appointment`; its example time is only illustrative. Set a unique `booking_request_id` for each new booking and retain the same ID and payload for retries. Follow the same rule for `lead_request_id` when creating leads.

**Executing appointment and lead requests writes real data.** Bookings can create Google Calendar events. The docs do not bypass database/provider configuration or Google consent. Replace `YOUR_BUSINESS_ID` and sample service IDs with provisioned values. The public documentation does not read tenant records.

`/health` and `/ready` require no authentication. The Retell webhook requires a fresh signature for the exact JSON bytes sent; Swagger does not generate signatures, and the API key cannot authorize webhooks. Use the flat function requests for normal manual testing. Live Retell uses signed envelopes as described below.

## Request examples

Send `Content-Type: application/json` and `x-api-key: <BUSINESS_TOOLS_KEY>` to all `/api/retell` routes. Each key is restricted to one business. IDs and contact information below are sample data; dates must be replaced with valid future dates from live availability. Live signed calls must load business information successfully before other tools; failures return `BUSINESS_CONTEXT_REQUIRED`.

```json
{"business_id":"demo-business"}
```

POST `/api/retell/get-business-information` returns `success`, `business_id`, `name`, `address`, `phone_number`, `timezone`, `operating_hours`, `service_area`, `policies`, `receptionist_instructions`, `current_local_time`, and `is_sample_data`.

POST `/api/retell/get-services`:

```json
{"business_id":"demo-business","service_query":"leaking basement pipe"}
```

Successful verification returns `service_found=true`, `match_status=supported`, and `service` containing `id`, `name`, `duration_minutes`, nullable `price`, and `emergency_eligible`. Other results return `service_found=false`, `service=null`, and `match_status=unknown|ambiguous|unsupported`.

Every verification response also includes `candidates`. For `ambiguous`, this is an ID-sorted, deduplicated array of configured `{id,name,description,active}` records. For all other statuses it is `[]`. Inactive services remain candidates when multiple services match; activity does not break a tie. A single inactive match returns `unsupported`.

Matching reads the business's current Supabase catalog on each request. Whole-query exact names, aliases, and descriptions take precedence. Otherwise, local English stemming and unordered word matching require all meaningful words from one catalog entry, with at least two meaningful words. For example, `leaking kitchen pipe` and `the kitchen pipes are leaking` match the configured `leaking pipe` alias. Unseen synonyms and relationships are not inferred: `my sink is leaking` returns `unknown` with the sample catalog. Generic requests such as `repair` also return `unknown`.

For `ambiguous`, ask the caller to distinguish the returned candidates and resubmit the clarified request. For `unknown`, request more detail. Never book a candidate until verification returns `supported`. Negated requests conservatively return `unknown` when their scope is unclear; literal configured symptoms such as `no hot water` remain matchable. Clarification wording belongs to Mira; the backend does not generate a question.

POST `/api/retell/check-availability`:

```json
{"business_id":"demo-business","service_id":"pipe-repair","date":"REPLACE_WITH_FUTURE_YYYY-MM-DD","period":"morning"}
```

Returns `success`, `timezone`, `available_slots` (zero to three `{start,end}` objects), and `is_sample_data`. Periods: `morning`, `afternoon`, `evening`, `any`. A preference filters appointment start time. Notice, duration, buffers, opening hours and horizon still apply. Buffered appointments must fit inside business hours. The sample closing time and after-buffer mean a one-hour appointment cannot start at 16:00 on a weekday.

POST `/api/retell/create-appointment`:

```json
{
  "business_id":"demo-business",
  "service_id":"pipe-repair",
  "customer_name":"Sample Caller",
  "customer_phone":"+15195550123",
  "service_address":"123 Sample Street, Cambridge, ON",
  "appointment_start":"REPLACE_WITH_EXACT_RETURNED_SLOT_START",
  "problem_description":"Basement pipe leaking",
  "sms_consent":false,
  "booking_request_id":"unique-call:booking:1"
}
```

This flat example is for manual API-key-authorized testing, where the tester supplies a stable `booking_request_id`. Live Retell requests must use a signed `{name, call, args}` envelope with **Payload: args only OFF**. For those requests, omit `booking_request_id`: the server derives it from the verified call ID, business, and a server-managed counter persisted in `BookingAttempt`. A legacy supplied ID is validated and discarded, so a model cannot change the idempotency key. See [Retell configuration](retell-setup.md#server-owned-appointment-identifiers) for counter and retry rules. Signed args-only bookings are rejected.

Phone numbers normalize to E.164; Canadian local numbers may be supplied. The backend computes the end time from the service. `sms_consent` defaults to false and must be explicitly true to queue a booking confirmation when SMS is enabled. Signed Retell bookings wait for `call_ended` or `call_analyzed`; flat manual API bookings send after persistence. Identical retries reuse the notification and cannot cause another send attempt. SMS failures do not change a successful booking response; the response confirms the appointment, not SMS delivery. Backend Zod enforces string limits and valid offset-bearing ISO timestamps even when Retell uses the simplified parameter schema.

Confirmed response:

```json
{"success":true,"appointment_id":"generated-id","booking_request_id":"server-owned-id-for-signed-calls","status":"confirmed","appointment_start":"RFC3339_TIME","message":"Appointment successfully created.","is_sample_data":true}
```

POST `/api/retell/create-lead`:

```json
{"business_id":"demo-business","service_requested":"pipe leak","notes":"Urgent request; callback needed","urgency":"urgent","caller_number":"+15195550123","customer_name":"Sample Caller","lead_request_id":"unique-call:lead:1"}
```

`caller_number` and `customer_name` are optional, so blocked caller ID does not prevent message capture. Urgency defaults to `unknown`; accepted values are `unknown`, `routine`, `urgent`. A saved lead returns `success`, `lead_id`, `status=open`, and a short message. This stores the message but does not send a notification or promise a callback time.

Failures:

```json
{"success":false,"error_code":"SLOT_UNAVAILABLE","message":"The selected appointment time is no longer available.","request_id":"trace-id"}
```

Stable codes include `INVALID_REQUEST`, `BUSINESS_NOT_FOUND`, `SERVICE_NOT_FOUND`, `SLOT_UNAVAILABLE`, `CALENDAR_UNAVAILABLE`, `BOOKING_FAILED`, `UNAUTHORIZED`, `IDEMPOTENCY_CONFLICT`, `BOOKING_IN_PROGRESS`, `BOOKING_RECONCILIATION_REQUIRED`, `DATABASE_UNAVAILABLE`, and `BUSINESS_CONFIGURATION_ERROR`. Unknown routes return `NOT_FOUND`.

Do not supply `retell_call_id` in function arguments. Live requests must use the signed envelope so call association can be trusted.
