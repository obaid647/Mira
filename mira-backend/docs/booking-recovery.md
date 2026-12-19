# Booking recovery

The Google Calendar API and PostgreSQL do not share a transaction. The durable attempt records the exact normalized input, resource, reserved interval, deterministic event ID and optional trusted Retell call ID before the insert.

## Prepared appointment actions

After an uncertain `commit_action` response, use `get_action_status` with the original token before proposing another action. Completed commits need no status check.

For operator recovery, inspect `AppointmentAction` and use `get_action_status` or the tenant-scoped reconciliation CLI. The action UUID also identifies a create journal. `PREPARED` is an uncommitted proposal. `EXECUTING` or `UNCERTAIN` requires inspection under the business and original calendar locks. Recovery reads provider state before finalizing the database. A matching create or move must have the expected ownership, times and operation metadata. For deletion, the same writable calendar must still be accessible and the event must be absent. A confirmed move increments the appointment revision, retires the old reservation and records a notification intent.

A `REVIEW` record requires an operator to inspect the original account and event, the database appointment and the operation evidence. Preserve reservations and contact staff when ownership, version or outcome is ambiguous. The CLI also prunes expired unused slots and challenges. [Staging recovery scenarios](phase-4-testing.md)

## Existing internal booking journals

| State | Meaning | Recovery |
| --- | --- | --- |
| PREPARED | Customer and recovery snapshot exist; no external insert has started. | Revalidate business rules and live availability, then insert. |
| INSERTING | An insert may have occurred; its result may be unknown. | Retrieve the deterministic event and verify metadata/time before saving. If missing, recheck and insert using the same ID. |
| CONFIRMED | Calendar event and database appointment were saved. | Return the original confirmation for identical retries. |
| FAILED | A definitive pre-insert or provider rejection occurred. | Start a new deliberate booking attempt after choosing a time. |

Run `npm run bookings:reconcile -- --business <business-id>` after connectivity returns. This privileged backend command logs identifiers and stable result codes only. It may create real missing events on that business's connected calendar. Recovery uses the same verified Google account and canonical calendar as the persisted attempt; disconnect pauses recovery, while account/calendar changes are blocked until pending attempts resolve. It does not contact callers. When SMS is enabled, successful recovery can queue the existing explicitly consented confirmation once.

If insertion was uncertain, an event lookup returning 404 does not release the reservation. Conflicting availability, past appointment times, changed configuration, changed calendar ID, or mismatched/canceled events remain unresolved for manual review. Review both Calendar and the booking attempt before deciding how to resolve them.

For internal booking callers, preserve `booking_request_id` to retry an uncertain operation. Identical keys with changed normalized input or trusted call context return `IDEMPOTENCY_CONFLICT`. Event ID collisions are retrieved and checked, never silently accepted.

Session advisory locks are held on a dedicated pg connection, not a pooled Prisma transaction. Broken or uncertain lock connections are discarded. Reservations protect intervals even after a crashed API process releases its lock. The lock pool requires a direct connection or Supabase session pooling.

All confirmed and unresolved reservations remain excluded from availability. Manual deletion of a confirmed Calendar event does not free the database reservation; a verified cancellation or staff reconciliation can resolve the discrepancy. Simultaneous manual events or other schedulers are not serialized by this backend, which is why the demo uses a dedicated calendar.
