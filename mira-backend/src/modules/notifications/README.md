# Booking SMS

Set `SMS_ENABLED=true` and configure `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_PHONE_NUMBER` (E.164). SMS defaults off. Apply migrations with `npm run db:deploy` before starting the updated backend.

Only explicit `sms_consent=true` in the saved booking snapshot queues a confirmation. The notification is committed in the same transaction as the appointment; no provider request runs inside that transaction. Historical bookings are not backfilled, and bookings created while SMS is disabled are not queued.

Retell bookings wait for a persisted, authenticated `call_ended` or `call_analyzed` event. Manual flat API bookings are eligible after saving. The process scans on startup and every five seconds, and wakes after bookings and webhook updates. Pending messages survive restarts. Missing end evidence leaves a Retell message pending indefinitely.

`SmsNotification` has a unique appointment/event key. An atomic database claim happens before invoking the reusable `SmsSender.sendSms({to, body})` adapter. This allows future rescheduling, cancellation and reminder workflows to supply their own stable event keys and messages; those workflows are not implemented here.

States: `PENDING` awaits readiness; `CLAIMED` has reserved its single send attempt; `ACCEPTED` means Twilio returned a message SID, not that the customer received it; `FAILED` is an explicit rejection; `UNKNOWN` is an uncertain result such as a timeout. A crash or result-save failure may leave `CLAIMED` permanently. No claimed/failed/unknown message is automatically resent. This prioritizes avoiding duplicate submissions over guaranteed delivery, and may miss a message if the process crashes after claiming but before sending. Inspect these rows and Twilio records before any manual intervention.

Twilio errors cannot roll back a committed appointment or fail an already persisted webhook. Logs contain notification IDs and safe status/error codes, never phone numbers, message bodies, credentials or raw provider errors. Treat the notification table as customer data. Email, delivery callbacks and manual resend tools remain deferred.
