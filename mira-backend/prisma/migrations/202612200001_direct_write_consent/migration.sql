-- The authenticated agent interprets caller intent for ordinary writes.
ALTER TABLE "AppointmentAction" DROP CONSTRAINT "confirmed_provider_dispatch";
