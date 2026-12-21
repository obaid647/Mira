# Two-business live acceptance

Automated tests use fake Google/Retell providers. Complete this checklist separately against two dedicated Google test accounts, two test calendars, two Retell agents and two inbound numbers. Mark test businesses `isSampleData:true`; live booking tests refuse other businesses. Keep SMS disabled unless deliberately testing consented messages to a controlled number.

## Setup

1. Use Node 24. Configure the operator key, Google OAuth client, encryption keyring, backend callback and PostgreSQL. Apply migrations with `npm run db:deploy`.
2. Provision businesses A and B through [the operator API](multi-tenancy.md), with different hours and services. Share an external service ID between them to verify that catalogues stay tenant-specific.
3. Issue separate tools and management keys for each business. Assign distinct Retell agents and inbound E.164 numbers in Mira and Retell. Install [the shared startup settings](retell-setup.md) in each agent.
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
- Retry a confirmed booking using its original request ID and arguments; verify one event and appointment. Offer the same time simultaneously through independent calendars; both may book. Competing bookings on one calendar must allow only one overlapping appointment.
- Use B's tools key with A's signed agent and mismatch an agent with the other inbound number. All must fail without returning another business's data. A call cannot change owner even if its webhook receipt already exists.
- Start a fresh call and call a non-startup tool first. Expect `BUSINESS_CONTEXT_REQUIRED`; after successful startup retrieval, retry successfully. Break startup retrieval and verify the agent explains the failure without claiming a booking or saved message.
- Rotate A's tools key, verify the replacement, revoke the old key and verify old-key rejection. B must remain operational. A tools key must not initiate OAuth; management keys must not execute receptionist tools.
- Replay a successful callback URL, use an expired link and revoke the initiating management key before callback. Each must fail without replacing the connection.
- Create an unresolved test booking using controlled failure injection. Switching its account/calendar must fail. Disconnect A, verify A cannot book and B still can, reconnect A's original account/calendar and run reconciliation. The original event must be recovered without duplication.
- Repeat disconnect when Google revocation is unavailable. Verify `REVOCATION_PENDING`, disabled local access, blocked reconnect and successful completion on retry. Never log credentials or callback URLs while recording evidence.

Record the business IDs, test timestamps, sanitized results and appointment/event identifiers. The full phase is accepted only when the automated checks and this live checklist pass; a skipped live suite is not live validation.

## Appointment lifecycle acceptance

Follow the [Retell staging setup](retell-setup.md) and [Calendar recovery runbook](booking-recovery.md). Keep hosted observations separate from automated test results.

- Ask to book and then select an offered time. Verify that the agent sends one booking request as soon as it has the required details. Move and cancel an identified appointment using natural requests. Try availability-only inquiries, ambiguous choices, interruptions, corrections and declines. Verify that the agent writes only after the intended action and details are clear.
- On a private lookup, give a natural affirmative such as “Go ahead” to the verification text request. Check that the first access call starts verification. Press Confirm verification in the private browser and report completion, then check that the second access call returns the first page and grant. Test a premature completion claim, a changed number, link expiration, grant expiration, a second caller and a different tenant.
- Cause a response to be lost after Calendar acts. Retry with the same tool, request ID and arguments and check that the same event is recovered without a duplicate event or appointment revision.
- Request a callback about a manual quote. Verify that the agent collects only missing facts and the backend records one lead. Compare the observed request counts with the staging acceptance table.
- Confirm only verification generates outbound SMS. Check inbound opt-out, fresh signed consent after an opt-in, and the signed provider status receipt.
