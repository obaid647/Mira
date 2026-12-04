# Mira

An Express/TypeScript MVP for a Retell Conversation Flow Agent. PostgreSQL stores business data, customers, confirmed appointments, leads, and call metadata. Google Calendar provides live busy information and receives bookings. Cambridge Plumbing and every seeded business detail are **SAMPLE DATA**.

## Run locally

Use Node **24 LTS**. From `mira-backend`:

```powershell
npm ci
Copy-Item .env.example .env  # only if .env does not already exist
```

Fill in the local `.env`. Do not commit it or paste secrets into logs/chat. See [Supabase setup](docs/supabase-setup.md), [Google authorization](docs/google-calendar-setup.md), and [Retell setup](docs/retell-setup.md).

```powershell
npm run db:deploy
npm run dev
```

Check `http://localhost:3000/health` and `/ready`. These check the process and PostgreSQL, not tenant provider connections. Configure `OPERATOR_API_KEY` and the Google OAuth client/encryption keyring. Manually provision businesses, scoped credentials, routing and calendar connections through the [multi-tenant operator API](docs/multi-tenancy.md). Runtime tokens are encrypted per business in PostgreSQL; shared refresh-token environment variables and local OAuth files are no longer used.

This workspace also has an ignored project-local Node 24 binary. If your system still uses Node 20, the optional PowerShell launcher runs npm with that binary:

```powershell
pwsh -File scripts/npm-local.ps1 run dev
# Or: powershell -File scripts/npm-local.ps1 run dev
```

Pass other npm arguments to the same launcher, such as `run typecheck` or `test`. Installing Node 24 normally makes standard `npm` commands sufficient.

For the optional demo draft, set `CONFIGURATION_ENVIRONMENT=sandbox` against a disposable database, run `npm run db:seed`, and publish a test workbook through the [import CLI](docs/configuration-import.md).

## Verify

```powershell
npm run typecheck
npm test
npm run test:database
npm run build
npm start
npm run providers:check -- --business <business-id>
```

`npm test` uses injected test doubles for external services. `test:database` runs real PostgreSQL in a disposable local cluster, exercises Prisma migrations and cross-connection locks, and removes the test cluster. No Docker is needed. The portable PostgreSQL dependency requires its npm postinstall scripts. Tests create only an isolated `mira_test_*` schema when `TEST_DATABASE_URL` is supplied. Prefer a separate disposable database; the suite never resets your public schema.

`providers:check` is read-only and reports database connectivity, Calendar FreeBusy, and Retell agent access independently. A passing probe does **not** prove event creation or a successful phone conversation. [End-to-end testing](docs/end-to-end.md) describes explicit live checks.

## API

Open `/docs` for Swagger or `/openapi.json` for the shared contract. Retell tool calls require a signed `{name, call, args}` envelope and a tenant tools key. Start by loading the active business configuration. The backend derives tenant identity from signed agent and number routing.

Provision tenants through the [operator API](docs/multi-tenancy.md). Use the [private import CLI](docs/configuration-import.md) to stage, approve, publish, and roll back Excel and Word revisions. See the [API examples](docs/api.md) and [Retell setup](docs/retell-setup.md).

Booking and lead tools perform real writes. Book with an exact returned slot. The backend assigns the booking request ID, and the agent supplies a stable lead request ID for a lead retry. Booking confirmations require `SMS_ENABLED=true`, the three Twilio settings, and explicit caller consent. Confirmations wait for a signed call-end event. See [notification behavior and failure handling](src/modules/notifications/README.md).

## Booking and recovery

A PostgreSQL session advisory lock serializes bookings per calendar. A durable booking attempt reserves the interval before the external insert. Stable request IDs, payload fingerprints, unique constraints, and deterministic Google event IDs make retries recoverable.

Signed Retell bookings use a server-owned identifier derived from the verified call ID, business, and a counter persisted in the existing booking journal. Retell does not generate the ID or counter; legacy ID arguments are validated and ignored. Identical retries reuse the journal, and changed details can advance the counter only after definitive failures. This MVP allows one successful booking per call. See [Retell setup](docs/retell-setup.md#server-owned-appointment-identifiers).

```powershell
npm run bookings:reconcile -- --business <business-id>
```

This command may create a missing event after rechecking availability, or save an existing event after a partial failure. Uncertain insert outcomes retain their reservation until resolved. See [recovery and limitations](docs/booking-recovery.md).

## Deployment later

Railway: select Node 24, install with `npm ci`, build with `npm run build`, use `npm run db:deploy` as the deployment migration command, and start with `npm start`. Set secrets as environment variables, bind the supplied `PORT`, and use `/ready` for readiness. Use the optional demo seed only in a sandbox deployment. Use a direct PostgreSQL connection or Supabase **session** pooler, never the transaction pooler for these session locks.

Apply migrations before starting this version; the SMS dispatcher scans durable pending notifications on startup and every five seconds. Failed or uncertain attempts are not automatically resent. Existing `SMS_ENABLED=true` settings are supported; the default remains false.

This phase includes manual multi-tenant provisioning and secure calendar onboarding. Dashboards, user accounts/memberships, billing, automated provisioning, agent synchronization, RAG, external queues, CRM, rescheduling/cancellation, reminders and multiple technician calendars remain future work. Two-account [live acceptance](docs/end-to-end.md) is required separately from automated checks.
