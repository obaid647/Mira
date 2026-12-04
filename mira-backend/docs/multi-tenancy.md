# Provisioning and tenant isolation

Mira has one database and explicitly scoped business records. Each business has one manually provisioned Retell agent, one or more unique inbound phone numbers, a dedicated Google account, and one selected calendar. There is no frontend or user login in this phase.

## Authentication

Configure a random `OPERATOR_API_KEY` of at least 32 characters in the backend secret store. Send it in `x-operator-key` only for provisioning and calendar administration. It cannot execute receptionist tools.

Issue business credentials through `POST /api/operator/businesses/:businessId/api-keys` with `{ "label": "Retell", "kind": "tools" }` or `{ "label": "Calendar management", "kind": "management" }`. Send these in `x-api-key`. Tools credentials execute receptionist tools only; management credentials operate that business's Google connection only. The operator response returns a random secret once. The database stores its SHA-256 hash, never the secret. Store issued secrets securely before closing the response.

`GET .../api-keys` returns metadata. `DELETE .../api-keys/:credentialId` revokes only that credential and invalidates its outstanding OAuth links. For rotation, issue a replacement, configure the consumer, verify it, then revoke the old credential. Do not reuse an operator key as an agent key.

The common principal/permission authorization layer is the extension point for future user authentication, business memberships and roles. Business identifiers in request bodies or URLs never grant access.

## Provision a business

All `/api/operator/businesses` operations require the operator header. Public `/docs` and `/openapi.json` document request schemas without querying or revealing tenant identifiers.

POST `/api/operator/businesses`:

```json
{
  "id": "north-plumbing",
  "name": "North Plumbing",
  "phoneNumber": "+15195550100",
  "address": "123 Example Street, Cambridge, ON",
  "timezone": "America/Toronto",
  "operatingHours": { "1": [{ "open": "09:00", "close": "17:00" }], "2": [{ "open": "09:00", "close": "17:00" }] },
  "serviceArea": ["Cambridge"],
  "policies": { "emergency": "Take a message; do not promise emergency dispatch." },
  "receptionistInstructions": "Ask callers whether parking is available.",
  "minimumNoticeMinutes": 120,
  "bufferBeforeMinutes": 0,
  "bufferAfterMinutes": 15,
  "bookingHorizonDays": 30,
  "slotIntervalMinutes": 15,
  "isSampleData": false
}
```

Hours use ISO weekdays 1–7, with multiple nonoverlapping windows allowed. Omitted weekdays are closed. Overnight windows are not supported; split schedules at the day boundary using valid same-day windows. Prices use the business's documented local currency; this phase does not introduce currency conversion.

GET `/api/operator/businesses` lists businesses; GET `/:businessId` returns configuration, services and inbound numbers. PATCH `/:businessId` updates the supplied configuration fields. Updates take the same business lock as booking so configuration cannot change halfway through a booking.

POST `/:businessId/services`:

```json
{ "name": "Pipe repair", "description": "Domestic pipe repairs", "aliases": ["leaking pipe"], "durationMinutes": 60, "active": true, "emergencyEligible": false }
```

The server generates draft service IDs. Before first publication, PATCH `/:businessId/services/:serviceId` can edit or deactivate a draft service. Referenced services are retained. After first publication, edits to business facts and service records return `CONFIGURATION_MANAGED_BY_IMPORT`. Publish revisions through the [import CLI](configuration-import.md).

PUT `/:businessId/retell-routing`:

```json
{ "agentId": "agent_configured_in_retell", "numbers": ["+15195550101"] }
```

This atomically replaces the routing configuration. Agents and E.164 inbound numbers are unique across businesses. The public business contact number is separate from inbound routing. Phone provisioning and Retell changes remain manual; configure both systems consistently. Routing changes do not transfer an existing call to another tenant.

## Data and concurrency boundaries

Every tenant repository operation receives business identity. Customer phone numbers, booking request IDs and lead request IDs are unique within the business. Google event IDs remain deterministic and include business identity. Composite foreign keys reject cross-business customer, service, appointment and booking relationships. Retell call IDs remain provider-global and cannot change owner, including on repeated webhooks.

Booking obtains a business advisory lock and then a calendar advisory lock on the same PostgreSQL session. Calendar operations use the business lock, preventing disconnect or credential replacement during a booking. Different businesses use independent locks and calendars. Use direct PostgreSQL or a session pooler; transaction pooling is incompatible with these locks.

New application tables and existing tenant tables have RLS enabled with no public policies and no grants to Supabase `anon`/`authenticated`. Use a trusted backend database role that owns the tables or has BYPASSRLS. Never expose that role to a browser. Do not add public Data API policies to the secret tables.

The SMS dispatcher and reconciliation are privileged backend workers. Notifications retain their composite appointment/business relationship. SMS continues using the separately configured platform Twilio sender; per-business SMS provisioning is outside this phase.

## Upgrade an existing installation

1. Back up the database and stop the old application and workers. Preflight existing calendar assignments for duplicates and webhook receipts without a matching call; the migration rejects these rather than guessing ownership.
2. Configure the new operator credential, Google encryption keyring and backend callback URI. Existing `API_KEY`, `DEMO_BUSINESS_ID`, `GOOGLE_REFRESH_TOKEN`, `GOOGLE_CALENDAR_ID` and `RETELL_AGENT_ID` no longer authorize or configure runtime tenants.
3. Run `npm run db:deploy`, then deploy the new application. Existing business/customer/appointment records and event IDs are preserved. Existing calendar references are retained as disconnected connection records.
4. Provision business keys and explicit routing. Reconnect each business through OAuth. For a legacy connection, the callback verifies live write access to the original calendar before restoring it and binding unresolved legacy attempts to the verified Google account. Recovery remains blocked if the original calendar cannot be verified.
5. Publish each approved configuration and update every Retell agent to the shared schemas, its own tools credential, and the required startup prompt. Verify provider access and bookings. Retire the old environment refresh token and ignored `.oauth-credentials.json` only after successful reconnection; neither is read by the new runtime.

Seeding is optional and runs only in the sandbox. Demo records are drafts until a sample configuration is published through the CLI.

## Acceptance record

Automated unit/API and disposable PostgreSQL tests cover tenant authorization, OAuth state, encrypted credential binding, exclusive account/calendar assignment, revocation, idempotency, migrations and concurrent bookings. They use fake Google/Retell providers. Follow [two-business live acceptance](end-to-end.md) separately; passing automated tests is not evidence that live accounts, consent or phone agents have been configured.
