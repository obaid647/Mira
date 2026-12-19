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

Booking, lead, and staff follow-up tools use exact prepared-action tokens. Appointment texts require an enabled tenant capability and explicit caller consent. Updates become eligible after signed call completion or the ten-minute fallback. Reminders follow the appointment revision and the approved lead time. See [notification behavior and recovery](src/modules/notifications/README.md).

To enable private customer verification, set `APPOINTMENT_VERIFICATION_ORIGIN` to the public HTTPS backend origin without a trailing slash and `APPOINTMENT_OTP_SECRET` to a dedicated random secret of at least 32 characters. Use the same settings on every instance. Verification uses the existing `RETELL_API_KEY`, `SMS_ENABLED=true`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, and production `TWILIO_WEBHOOK_ORIGIN` configuration. Verification texts are sent during the call after separate consent. If a deployment interrupts submission, the challenge may expire before a text arrives. The agent uses staff assistance when verification cannot be completed. See [Retell setup](docs/retell-setup.md#shared-appointment-instructions).

## Booking and recovery

A PostgreSQL session advisory lock serializes bookings per calendar. A durable booking attempt reserves the interval before the external insert. Stable request IDs, payload fingerprints, unique constraints, and deterministic Google event IDs make retries recoverable.

Signed Retell bookings use an expiring slot and a durable prepared action bound to the tenant, call and configuration revision. Exact caller confirmation authorizes one mutation. The same call can complete multiple separately confirmed requests. See [Retell appointment setup](docs/retell-setup.md#shared-appointment-instructions).

```powershell
npm run bookings:reconcile -- --business <business-id>
```

This command may create a missing event after rechecking availability, or save an existing event after a partial failure. Uncertain insert outcomes retain their reservation until resolved. See [recovery and limitations](docs/booking-recovery.md).

## Deployment later

Railway: select Node 24, install with `npm ci`, build with `npm run build`, use `npm run db:deploy` as the deployment migration command, and start with `npm start`. Set secrets as environment variables, bind the supplied `PORT`, and use `/ready` for readiness. Use the optional demo seed only in a sandbox deployment. Use a direct PostgreSQL connection or Supabase **session** pooler, never the transaction pooler for these session locks.

Apply migrations before starting this version. The SMS dispatcher processes durable work on startup and every five seconds. Set `TWILIO_WEBHOOK_ORIGIN` when enabling production SMS and wire the sender’s signed inbound webhook. See [Phase 5 staging acceptance](docs/end-to-end.md#phase-5-staging-acceptance).

The backend supports appointment changes, customer texts, prepared leads, the operator staff queue, and marketing controls. Dashboards, owner authentication, billing, automated provisioning, and multiple calendars per tenant remain future work. Two-account [live acceptance](docs/end-to-end.md) is tracked separately from automated checks.
