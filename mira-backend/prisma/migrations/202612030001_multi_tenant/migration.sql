BEGIN;
-- Fail before changing existing data when manual correction is required.
DO $$ DECLARE conflicts TEXT; BEGIN
  SELECT string_agg("calendarId" || ' => ' || ids, '; ') INTO conflicts
  FROM (SELECT "calendarId", string_agg("id", ', ') AS ids FROM "Business" WHERE "calendarId" IS NOT NULL GROUP BY "calendarId" HAVING count(*) > 1) duplicates;
  IF conflicts IS NOT NULL THEN
    RAISE EXCEPTION 'Duplicate calendar assignments: %', conflicts;
  END IF;
  SELECT string_agg(r."retellCallId", ', ') INTO conflicts FROM "WebhookReceipt" r LEFT JOIN "CallLog" c ON c."retellCallId" = r."retellCallId" WHERE c."id" IS NULL;
  IF conflicts IS NOT NULL THEN
    RAISE EXCEPTION 'Webhook receipts have no call owner: %', conflicts;
  END IF;
END $$;

ALTER TABLE "Business" ADD COLUMN "receptionistInstructions" TEXT NOT NULL DEFAULT '';
CREATE TABLE "BusinessApiKey" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "label" TEXT NOT NULL, "kind" TEXT NOT NULL CHECK ("kind" IN ('tools', 'management')),
  "secretHash" TEXT NOT NULL UNIQUE, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revokedAt" TIMESTAMPTZ(3)
);
CREATE INDEX "BusinessApiKey_businessId_idx" ON "BusinessApiKey"("businessId");
CREATE UNIQUE INDEX "BusinessApiKey_id_businessId_key" ON "BusinessApiKey"("id","businessId");
CREATE TABLE "BusinessPhoneNumber" (
  "number" TEXT PRIMARY KEY CHECK ("number" ~ '^\+[1-9][0-9]{7,14}$'),
  "businessId" TEXT NOT NULL REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "BusinessPhoneNumber_businessId_idx" ON "BusinessPhoneNumber"("businessId");
CREATE TABLE "GoogleCalendarConnection" (
  "id" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL UNIQUE REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "googleSubject" TEXT UNIQUE, "accountEmail" TEXT, "selectedCalendarId" TEXT UNIQUE,
  "scopes" TEXT[] NOT NULL, "status" TEXT NOT NULL DEFAULT 'DISCONNECTED'
    CHECK ("status" IN ('CONNECTED','NOT_SELECTED','REAUTH_REQUIRED','DISCONNECTED','REVOCATION_PENDING')),
  "encryptedToken" TEXT, "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ(3) NOT NULL
);
INSERT INTO "GoogleCalendarConnection" ("id","businessId","selectedCalendarId","scopes","updatedAt")
SELECT 'legacy:' || "id", "id", "calendarId", ARRAY[]::TEXT[], CURRENT_TIMESTAMP FROM "Business";
CREATE TABLE "GoogleOAuthState" (
  "stateHash" TEXT PRIMARY KEY, "businessId" TEXT NOT NULL REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "credentialId" TEXT, "operatorHash" TEXT,
  "version" INTEGER NOT NULL, "encryptedVerifier" TEXT NOT NULL, "nonce" TEXT NOT NULL,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL, "consumedAt" TIMESTAMPTZ(3),
  CHECK (("credentialId" IS NULL) <> ("operatorHash" IS NULL)),
  FOREIGN KEY ("credentialId","businessId") REFERENCES "BusinessApiKey"("id","businessId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "GoogleOAuthState_expiresAt_idx" ON "GoogleOAuthState"("expiresAt");
ALTER TABLE "BookingAttempt" ADD COLUMN "googleSubject" TEXT;
ALTER TABLE "BookingAttempt" DROP CONSTRAINT "BookingAttempt_pkey";
ALTER TABLE "BookingAttempt" ADD PRIMARY KEY ("businessId", "bookingRequestId");
DROP INDEX "Appointment_bookingRequestId_key";
DROP INDEX "Lead_leadRequestId_key";
CREATE UNIQUE INDEX "Lead_businessId_leadRequestId_key" ON "Lead"("businessId","leadRequestId");
ALTER TABLE "CallLog" ADD COLUMN "businessInformationRetrievedAt" TIMESTAMPTZ(3);
ALTER TABLE "WebhookReceipt" ADD COLUMN "businessId" TEXT;
UPDATE "WebhookReceipt" r SET "businessId" = c."businessId" FROM "CallLog" c WHERE c."retellCallId" = r."retellCallId";
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "WebhookReceipt" WHERE "businessId" IS NULL) THEN
    RAISE EXCEPTION 'Unowned webhook receipts; inspect WebhookReceipt before migration';
  END IF;
END $$;
ALTER TABLE "WebhookReceipt" ALTER COLUMN "businessId" SET NOT NULL;
ALTER TABLE "WebhookReceipt" ADD FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- No browser/database API access. Prisma uses the trusted backend database role.
DO $$ DECLARE t TEXT; r TEXT; BEGIN
  FOREACH t IN ARRAY ARRAY['Business','Service','Customer','Appointment','BookingAttempt','CallLog','Lead','WebhookReceipt','SmsNotification','BusinessApiKey','BusinessPhoneNumber','GoogleCalendarConnection','GoogleOAuthState'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', t);
    FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', t, r);
      END IF;
    END LOOP;
  END LOOP;
END $$;
COMMIT;
