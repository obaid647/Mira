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
npm run db:seed
npm run dev
```

Check `http://localhost:3000/health` and `/ready`. `/health` checks the process; `/ready` checks PostgreSQL. Calendar credentials are not tested by either endpoint. Missing or malformed required environment values prevent startup. Configure the Google client ID, secret and calendar ID together. The existing authorization helper saves the local refresh token to ignored `.oauth-credentials.json`; no token copy to `.env` is needed. Until consent completes, Calendar actions return errors.

This workspace also has an ignored project-local Node 24 binary. If your system still uses Node 20, the optional PowerShell launcher runs npm with that binary:

```powershell
pwsh -File scripts/npm-local.ps1 run dev
# Or: powershell -File scripts/npm-local.ps1 run dev
```

Pass other npm arguments to the same launcher, such as `run typecheck` or `test`. Installing Node 24 normally makes standard `npm` commands sufficient.

## Verify

```powershell
npm run typecheck
npm test
npm run test:database
npm run build
npm start
npm run providers:check
```

`npm test` uses injected test doubles for external services. `test:database` runs real PostgreSQL in a disposable local cluster, exercises Prisma migrations and cross-connection locks, and removes the test cluster. No Docker is needed. The portable PostgreSQL dependency requires its npm postinstall scripts. Tests create only an isolated `mira_test_*` schema when `TEST_DATABASE_URL` is supplied. Prefer a separate disposable database; the suite never resets your public schema.

`providers:check` is read-only and reports database connectivity, Calendar FreeBusy, and Retell agent access independently. A passing probe does **not** prove event creation or a successful phone conversation. [End-to-end testing](docs/end-to-end.md) describes explicit live checks.

## API

Open [Swagger UI](http://localhost:3000/docs) after starting the backend. Click **Authorize**, enter your `API_KEY` without a prefix, then select an endpoint and use **Try it out → Execute**. Start with `get-business-information` or `get-services`. The [OpenAPI JSON](http://localhost:3000/openapi.json) can also be imported into other API clients. Replace the host/port when testing another environment; documentation is available in production too.

For booking, choose a future date within the configured booking window, check availability, and copy an exact returned slot start into `create-appointment`. Adjust the sample business/service IDs to your configuration. Use a new request ID for each new booking or lead and keep the same ID and payload for retries. **Appointment and lead requests perform real writes**, including Google Calendar events for bookings. Existing database/provider configuration is still required. Authorization stays in memory for the current page; re-enter it after a reload.

All function endpoints use `POST /api/retell/<function-name-with-hyphens>` and require `x-api-key`. Direct tests send flat JSON; live Retell sends a signed `{name, call, args}` envelope. The demo key is authorized only for `DEMO_BUSINESS_ID`. Webhooks use Retell signatures instead of the demo API key.

- `get-business-information`
- `get-services`
- `check-availability`
- `create-appointment`
- `create-lead`

See [API examples](docs/api.md) and the five JSON parameter schemas in `docs/retell-functions/`. Booking confirmations use the Twilio Node SDK when `SMS_ENABLED=true` and `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_PHONE_NUMBER` are configured. Keep your Twilio number in E.164 format. Explicit `sms_consent=true` queues one confirmation; Retell bookings send only after a signed call-end event, while manual API bookings send after saving. The agent should ask permission and explain that a text will be attempted after the call, without claiming delivery. See [notification behavior and failure handling](src/modules/notifications/README.md).

## Booking and recovery

A PostgreSQL session advisory lock serializes bookings per calendar. A durable booking attempt reserves the interval before the external insert. Stable request IDs, payload fingerprints, unique constraints, and deterministic Google event IDs make retries recoverable.

Signed Retell bookings use a server-owned identifier derived from the verified call ID, business, and a counter persisted in the existing booking journal. Retell does not generate the ID or counter; legacy ID arguments are validated and ignored. Identical retries reuse the journal, and changed details can advance the counter only after definitive failures. This MVP allows one successful booking per call. See [Retell setup](docs/retell-setup.md#server-owned-appointment-identifiers).

```powershell
npm run bookings:reconcile
```

This command may create a missing event after rechecking availability, or save an existing event after a partial failure. Uncertain insert outcomes retain their reservation until resolved. See [recovery and limitations](docs/booking-recovery.md).

## Deployment later

Railway: select Node 24, install with `npm ci`, build with `npm run build`, use `npm run db:deploy` as the deployment migration command, and start with `npm start`. Set secrets as environment variables, bind the supplied `PORT`, and use `/ready` for readiness. Seed the demo manually once; do not reseed automatically on every deployment. Use a direct PostgreSQL connection or Supabase **session** pooler, never the transaction pooler for these session locks.

Apply migrations before starting this version; the SMS dispatcher scans durable pending notifications on startup and every five seconds. Failed or uncertain attempts are not automatically resent. Existing `SMS_ENABLED=true` settings are supported; the default remains false.

This MVP excludes dashboards, billing, onboarding, number provisioning, agent creation, RAG, external queue infrastructure, CRM, rescheduling/cancellation, scheduled reminders, and multiple technician calendars. The supplied PDF is a broader roadmap, not an additional implementation instruction.
