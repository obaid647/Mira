# Booking recovery

The Google Calendar API and PostgreSQL do not share a transaction. The durable attempt records the exact normalized input, resource, reserved interval, deterministic event ID and optional trusted Retell call ID before the insert.

| State | Meaning | Recovery |
| --- | --- | --- |
| PREPARED | Customer and recovery snapshot exist; no external insert has started. | Revalidate business rules and live availability, then insert. |
| INSERTING | An insert may have occurred; its result may be unknown. | Retrieve the deterministic event and verify metadata/time before saving. If missing, recheck and insert using the same ID. |
| CONFIRMED | Calendar event and database appointment were saved. | Return the original confirmation for identical retries. |
| FAILED | A definitive pre-insert or provider rejection occurred. | Start a new deliberate booking attempt after choosing a time. |

Run `npm run bookings:reconcile -- --business <business-id>` after connectivity returns. This privileged backend command logs identifiers and stable result codes only. It may create real missing events on that business's connected calendar. Recovery uses the same verified Google account and canonical calendar as the persisted attempt; disconnect pauses recovery, while account/calendar changes are blocked until pending attempts resolve. It does not contact callers. When SMS is enabled, successful recovery can queue the existing explicitly consented confirmation once.

If insertion was uncertain, an event lookup returning 404 does not release the reservation. Conflicting availability, past appointment times, changed configuration, changed calendar ID, or mismatched/canceled events remain unresolved for manual review. Review both Calendar and the booking attempt before deciding how to resolve them; cancellation/rescheduling is outside this MVP.

For signed Retell calls, the server allocates `retell:<SHA256(business_id + NUL + trusted_call_id)>:booking:<counter>` under the calendar lock. The identifier and counter are durably represented in the existing booking attempt before Calendar insertion. The request's legacy ID, if present, is validated and discarded. Retries reuse matching persisted normalized input. Only changed input after definitive failures advances the counter; changed input while an attempt is prepared, uncertain, or confirmed returns `IDEMPOTENCY_CONFLICT`. One successful appointment per call is supported. Older persisted call attempts are matched and recovered using their existing identifiers.

For manual flat API tests, do not change `booking_request_id` to retry an uncertain operation. Identical keys with changed normalized input or trusted call context return `IDEMPOTENCY_CONFLICT`. Event ID collisions are retrieved and checked, never silently accepted.

Session advisory locks are held on a dedicated pg connection, not a pooled Prisma transaction. Broken or uncertain lock connections are discarded. Reservations protect intervals even after a crashed API process releases its lock. The lock pool requires a direct connection or Supabase session pooling.

All confirmed and unresolved reservations remain excluded from availability. Manual deletion of a confirmed Calendar event does not free the database reservation; synchronization of external edits is not implemented. Simultaneous manual events or other schedulers are not serialized by this backend, which is why the demo uses a dedicated calendar.
