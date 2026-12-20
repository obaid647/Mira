# Calendar write recovery

When Retell sees a timeout or `operation_pending` on an appointment write, repeat the same tool with its original request ID and exact arguments. Mira checks the same tenant and call, validates any required grant, and uses the existing operation journal and payload fingerprint. A verified provider result becomes the durable result. An unresolved provider attempt retains its reservation and returns `operation_pending`.

For an operator investigation, run npm run bookings:reconcile with the existing business argument on the correct environment. Check the operation result and the original event in the tenant's selected Calendar. Create recovery checks the event ID, tenant, request fingerprint, time and location. Move recovery checks the original event and operation marker. Cancellation recovery verifies absence using the original event ID and Calendar. Retell communicates a successful outcome only after the backend confirms it.
