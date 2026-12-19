# Two-business live acceptance

Automated tests use fake Google/Retell providers. Complete this checklist separately against two dedicated Google test accounts, two test calendars, two Retell agents and two inbound numbers. Mark test businesses `isSampleData:true`; live booking tests refuse other businesses. Keep SMS disabled unless deliberately testing consented messages to a controlled number.

## Setup

1. Use Node 24. Configure the operator key, Google OAuth client, encryption keyring, backend callback and PostgreSQL. Apply migrations with `npm run db:deploy`.
2. Provision businesses A and B through [the operator API](multi-tenancy.md), with different hours and services. Share an external service ID between them to verify that catalogues stay tenant-specific.
3. Issue separate tools and management keys for each business. Assign distinct Retell agents and inbound E.164 numbers in Mira and Retell. Install [the shared startup settings](retell-setup.md#startup-context) in each agent.
4. Complete [OAuth and calendar selection](google-calendar-setup.md) separately while signed into each Google account. Verify that selecting A's account or calendar for B is rejected.
5. Set `CONFIGURATION_ENVIRONMENT=sandbox` on the isolated staging deploy. [Publish approved test configurations](configuration-import.md) for both tenants.
6. Run `npm run providers:check -- --business <A>` and repeat for B. This tests FreeBusy and assigned-agent access without creating bookings.

## Read-only live test

Set `LIVE_TEST_ENABLED=true` and `LIVE_BUSINESS_IDS=<A>,<B>`, then run `npm run test:live`. The suite requires different Google subjects and calendars and reads FreeBusy through each encrypted connection. Keep `LIVE_BOOKING_ENABLED` unset for this check.

## Explicit real-event test

Set `LIVE_BOOKING_ENABLED=true`, `LIVE_TEST_START_A`, `LIVE_TEST_START_B`, `LIVE_SERVICE_ID_A` and `LIVE_SERVICE_ID_B`. Choose future RFC3339 starts already confirmed available for their respective services, then run `npm run test:live` again.

This creates real sample events and database appointments. Both tenants deliberately use the same request identifier; the suite checks separate appointments/events and independently deduplicates retries. It does not automatically delete bookings or events. Use dedicated disposable test calendars and remove fixtures manually after the entire acceptance run.

## Phone acceptance and failures

- Call both inbound numbers using the same caller number. The first business-specific action must retrieve business information. Verify the correct greeting/details, hours, matched services, and effective capabilities. Book on the direct-booking tenant and verify assessment-only types are unavailable for direct booking. Check tenant ownership of events, customers, appointments, calls, and optional leads.
- Retry a confirmed booking using its original action token; verify one event and appointment. Offer the same time simultaneously through independent calendars; both may book. Competing bookings on one calendar must allow only one overlapping appointment.
- Use B's tools key with A's signed agent and mismatch an agent with the other inbound number. All must fail without returning another business's data. A call cannot change owner even if its webhook receipt already exists.
- Start a fresh call and call a non-startup tool first. Expect `BUSINESS_CONTEXT_REQUIRED`; after successful startup retrieval, retry successfully. Break startup retrieval and verify the agent retries once, then explains the failure without claiming a booking or saved message.
- Rotate A's tools key, verify the replacement, revoke the old key and verify old-key rejection. B must remain operational. A tools key must not initiate OAuth; management keys must not execute receptionist tools.
- Replay a successful callback URL, use an expired link and revoke the initiating management key before callback. Each must fail without replacing the connection.
- Create an unresolved test booking using controlled failure injection. Switching its account/calendar must fail. Disconnect A, verify A cannot book and B still can, reconnect A's original account/calendar and run reconciliation. The original event must be recovered without duplication.
- Repeat disconnect when Google revocation is unavailable. Verify `REVOCATION_PENDING`, disabled local access, blocked reconnect and successful completion on retry. Never log credentials or callback URLs while recording evidence.

Record the business IDs, test timestamps, sanitized results and appointment/event identifiers. The full phase is accepted only when the automated checks and this live checklist pass; a skipped live suite is not live validation.

## Appointment lifecycle acceptance

Use the [shared appointment instructions](retell-setup.md#shared-appointment-instructions) for the two-tenant staged phone scenarios and the [booking recovery runbook](booking-recovery.md) for interrupted actions. Record hosted evidence separately from local tests.

- On an unpublished staging agent, interrupt a prepared readback midway with “Yeah.” Verify no mutation and confirm that Mira repeats the full readback with the same token. Reply “Okay” when the readback finishes and verify one mutation. Repeat with a refusal, a time correction, and a conditional reply. Check the confirmation reason codes by request ID using sanitized logs.
- Ask the two optional SMS questions separately, decline one, and confirm the final appointment with “Sure.” Verify that only the accepted purpose is recorded and that retrying the action queues no duplicate messages. Exercise each case on the dedicated test calendar and sender.

## Phase 5 staging acceptance

1. Confirm Railway is pointed at isolated staging PostgreSQL and the test calendars. Deploy the Phase 5 build from `mira-backend` with Node 24, apply `npm run db:deploy`, and check `/health`, `/ready`, and `/openapi.json`. Use `CONFIGURATION_ENVIRONMENT=sandbox` and configure staging-only operator, database, Google, and Retell credentials.
2. In Railway set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, and `TWILIO_WEBHOOK_ORIGIN`. Use a controlled staging sender and the exact public HTTPS origin. In Twilio configure the existing sender’s inbound SMS handler as HTTP POST to `<origin>/api/webhooks/twilio/inbound`. When Advanced Opt-Out is already configured for the sender, ensure its inbound webhook delivers `OptOutType`. Twilio status callbacks are attached by Mira to each submission. Enable `SMS_ENABLED=true` after setting the credentials and inbound route.
3. Publish two unrelated approved sandbox configurations with distinct staff destinations and marketing email addresses. Enable updates and reminders in one configuration and exercise disabled capabilities in the other. Import the current 21 generated tools on the staging agents, retain signed envelopes and per-tenant tools keys, and use the [shared Retell instructions](retell-setup.md).
4. From controlled test handsets, book, move, and cancel appointments using independent update and reminder consent. Check the appointment timezone and approved details in each message. Verify the reminder time through the operator API, then restart or redeploy the service before a due reminder. For a faster staging check, publish an approved short lead time and book far enough ahead to schedule the reminder. Verify a short-notice booking skips reminders, and that a moved or cancelled appointment suppresses the old reminder. Withhold call-end delivery for a staging call and verify its update becomes eligible after ten minutes. Replaying the call-end event afterward should leave one logical text.
5. Check accepted and delivered outcomes against Twilio Message Logs. Text STOP from the shared test recipient and verify pending customer texts are suppressed for both businesses. Text START and verify that each business still requires new consent. If Twilio or the carrier does not emit a verifiable START for that sender, the block stays in effect. Exercise signed voice withdrawal on one tenant and verify the other tenant's consent is unaffected.
6. Record a lead and a complaint follow-up, retry each with its token, and review the queue and provider outcomes through the operator API. Test no configured destination, provider failure, a missing marketing email, a genuine supplier, a corrected solicitation classification, and the emergency direction. Confirm a notification receipt leaves the staff request unchanged.
7. Keep transfer gated. Test the controlled destination and Retell failure edge on an unpublished staging agent. Retrieve the current `publicationRevision` and `retellAgentId` from `GET /api/operator/businesses/<id>`. Send `PUT /api/operator/businesses/<id>/transfer-approval` using the operator key and JSON fields `agentId`, `destination`, `publicationRevision`, and `stagingTestPassed: true`. Exercise an inbound call during approved hours and test outside hours, on a browser call, and for confirmed solicitation. Route unavailable and failed transfers to staff follow-up. Use DELETE on the same path to revoke the attestation.
8. Record the staging revision, time, business IDs, sanitized request and notification identifiers, and observed outcomes. Keep hosted acceptance pending until the provider and phone checks have passed.

## Phase 6 Retell tool timing

The signed PostgreSQL integration workload exercised all 21 Retell endpoints with the SMS link workflow enabled and mocked providers. Timing starts at Express entry and ends when the response finishes. The report includes HTTP 200 outcomes, including business refusals. It records the sample count, p50, p95, median SQL executions, advisory lock wait, Calendar calls and duration, and response bytes per endpoint. To capture a comparable report from `mira-backend`, set `MIRA_PROFILE_RETELL` to `before` or `after` and run `npm run test:database` against disposable PostgreSQL. The report is written to `.cache/retell-profile-before.json` or `.cache/retell-profile-after.json`.

| Tool | Samples per run | p50 before → after | p95 before → after | Median SQL executions | Median Calendar calls |
|---|---:|---:|---:|---:|---:|
| `create_appointment` | 33 | 67.55 → 42.51 ms | 169.10 → 67.68 ms | 59 → 49 | 3 → 2 |
| `check_availability` | 50 | 40.35 → 21.59 ms | 59.22 → 36.32 ms | 43 → 32 | 1 → 1 |
| `get_services` | 49 | 18.31 → 7.28 ms | 33.16 → 12.59 ms | 15 → 9 | 0 → 0 |
| `reschedule_appointment` | 5 | 27.37 → 34.41 ms | 73.15 → 40.27 ms | 39 → 32 | 3 → 3 |
| `cancel_appointment` | 8 | 38.79 → 24.46 ms | 132.24 → 131.56 ms | 33 → 26 | 1 → 1 |

Calendar creation still checks conflicts immediately before insertion. Median Retell response sizes stayed the same. A few low-sample tools had higher observed p95 times, and rescheduling had a higher observed median despite fewer SQL executions. These local measurements use a fake Calendar. Hosted provider timing and real inbound acceptance remain open.
