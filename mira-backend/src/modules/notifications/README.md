# SMS lifecycle and recovery

Apply migrations with `npm run db:deploy`. Set `SMS_ENABLED=true`, the Twilio account SID, auth token, shared E.164 sender, and `TWILIO_WEBHOOK_ORIGIN` to the public HTTPS origin without a trailing slash. The startup worker checks durable work every five seconds. The status webhook can still update records while outbound SMS is disabled.

The appointment commit transaction writes history, records explicit consent evidence, invalidates superseded notifications, and queues eligible texts. Booking, change, and cancellation texts become eligible after a signed call-end event or ten minutes after commit. Reminders use the appointment instant minus the published lead time. Reminders already due when the appointment action commits are skipped.

Appointment updates use tenant-and-recipient consent. Each appointment has its own reminder consent, which follows the appointment when rescheduled. Voice withdrawal applies to the signed tenant and authorized recipient. Twilio STOP and provider opt-out errors block the sender-recipient pair across all tenants that share it. A verified newer START lifts the provider block and requires fresh consent for each business. Suppressed work stays suppressed. The dispatcher's final check also respects current published capabilities and destinations.

| State | Operator interpretation |
|---|---|
| `SCHEDULED` | Waiting for the reminder time. |
| `PENDING` | Waiting for call completion, dispatch, or a safe retry. |
| `CLAIMED` | A worker reserved the row. A lease can return a claim to the queue before submission begins. |
| `ACCEPTED` | Twilio accepted submission. A delivery receipt may still arrive. |
| `DELIVERED` | Twilio reported delivery. |
| `FAILED` / `UNDELIVERED` | Twilio rejected submission or reported failed delivery. |
| `SUPPRESSED` / `INVALIDATED` | Consent, sender state, policy, or the linked record prevented submission. |
| `UNKNOWN` | The provider outcome could not be established. A later signed callback or exact SID lookup may resolve it. |

Review failed or uncertain rows at `GET /api/operator/notifications?business_id=<business>&state=UNKNOWN` with the operator key. Compare the returned SID, when available, with Twilio Message Logs. The dispatcher retries only confirmed rate-limit rejections, up to two times. Unknown submissions stay available for review. A withdrawal or appointment change can stop future submissions. Once submission starts, Mira cannot recall a message from Twilio.

Staff requests and notification outcomes use different records. Start at `GET /api/operator/follow-ups?business_id=<business>&status=PENDING`. Inspect a request with `GET /api/operator/follow-ups/<id>?business_id=<business>` and update it with `PATCH /api/operator/follow-ups/<id>` using `business_id` and `status`. The status advances through `ACKNOWLEDGED`, `IN_PROGRESS`, and `COMPLETED`. Cancel an open request with `CANCELLED`. A delivery receipt never advances a staff task.

Logs include notification IDs and safe status codes. Use the authenticated operator routes for the minimum customer details needed to resolve a request. For the hosted procedure, see [Phase 5 staging acceptance](../../../docs/end-to-end.md#phase-5-staging-acceptance).
