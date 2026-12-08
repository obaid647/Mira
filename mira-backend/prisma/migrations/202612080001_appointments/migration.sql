-- CreateEnum
CREATE TYPE "AppointmentOperation" AS ENUM ('CREATE_APPOINTMENT', 'RESCHEDULE_APPOINTMENT', 'CANCEL_APPOINTMENT');

-- CreateEnum
CREATE TYPE "ActionState" AS ENUM ('PREPARED', 'WITHDRAWN', 'EXECUTING', 'UNCERTAIN', 'COMPLETED', 'FAILED', 'REVIEW');

-- AlterEnum
ALTER TYPE "AppointmentStatus" ADD VALUE 'CANCELLED';

-- AlterEnum
ALTER TYPE "SmsState" ADD VALUE 'INVALIDATED';

-- AlterTable
ALTER TABLE "Appointment" ADD COLUMN     "providerETag" TEXT,
ADD COLUMN     "reservedEnd" TIMESTAMPTZ(3),
ADD COLUMN     "reservedStart" TIMESTAMPTZ(3),
ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "typeId" TEXT,
ADD COLUMN     "typeName" TEXT,
ALTER COLUMN "serviceAddress" DROP NOT NULL;

-- AlterTable
ALTER TABLE "SmsNotification" ADD COLUMN     "appointmentRevision" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "AppointmentSlot" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "callLogId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "publicationRevision" INTEGER NOT NULL,
    "calendarId" TEXT NOT NULL,
    "googleSubject" TEXT,
    "appointmentId" TEXT,
    "appointmentRevision" INTEGER,
    "scope" JSONB NOT NULL,
    "startTime" TIMESTAMPTZ(3) NOT NULL,
    "endTime" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AppointmentSlot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentSlotService" (
    "slotId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,

    CONSTRAINT "AppointmentSlotService_pkey" PRIMARY KEY ("slotId","businessId","versionId","serviceId")
);

-- CreateTable
CREATE TABLE "AppointmentAction" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "callLogId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "publicationRevision" INTEGER NOT NULL,
    "requestId" TEXT NOT NULL,
    "kind" "AppointmentOperation" NOT NULL,
    "state" "ActionState" NOT NULL DEFAULT 'PREPARED',
    "fingerprint" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "question" TEXT NOT NULL,
    "turnCount" INTEGER NOT NULL,
    "transcriptDigest" TEXT NOT NULL,
    "evidence" TEXT,
    "grantId" TEXT,
    "slotId" TEXT,
    "appointmentId" TEXT,
    "appointmentRevision" INTEGER,
    "providerETag" TEXT,
    "outcome" JSONB,
    "reservedStart" TIMESTAMPTZ(3),
    "reservedEnd" TIMESTAMPTZ(3),
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppointmentAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentVerification" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "callLogId" TEXT NOT NULL,
    "customerId" TEXT,
    "phoneDigest" TEXT NOT NULL,
    "consentDigest" TEXT NOT NULL,
    "codeDigest" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "authorization" TEXT,
    "authorizedUntil" TIMESTAMPTZ(3),

    CONSTRAINT "AppointmentVerification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentChange" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "appointmentId" TEXT NOT NULL,
    "actionId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "before" JSONB,
    "after" JSONB NOT NULL,
    "providerOutcome" TEXT NOT NULL,
    "notificationIntent" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppointmentChange_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentServiceItem" (
    "appointmentId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "AppointmentServiceItem_pkey" PRIMARY KEY ("appointmentId","businessId","serviceId")
);

-- CreateIndex
CREATE INDEX "AppointmentSlot_expiresAt_idx" ON "AppointmentSlot"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "AppointmentSlot_id_businessId_versionId_key" ON "AppointmentSlot"("id", "businessId", "versionId");

-- CreateIndex
CREATE UNIQUE INDEX "slot_binding_key" ON "AppointmentSlot"("id", "businessId", "callLogId", "versionId", "publicationRevision");

-- CreateIndex
CREATE INDEX "AppointmentAction_businessId_state_reservedStart_reservedEn_idx" ON "AppointmentAction"("businessId", "state", "reservedStart", "reservedEnd");

-- CreateIndex
CREATE INDEX "AppointmentAction_expiresAt_idx" ON "AppointmentAction"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "AppointmentAction_businessId_callLogId_requestId_key" ON "AppointmentAction"("businessId", "callLogId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "AppointmentAction_id_businessId_key" ON "AppointmentAction"("id", "businessId");

-- CreateIndex
CREATE UNIQUE INDEX "AppointmentVerification_authorization_key" ON "AppointmentVerification"("authorization");

-- CreateIndex
CREATE INDEX "AppointmentVerification_businessId_phoneDigest_createdAt_idx" ON "AppointmentVerification"("businessId", "phoneDigest", "createdAt");

-- CreateIndex
CREATE INDEX "AppointmentVerification_businessId_callLogId_createdAt_idx" ON "AppointmentVerification"("businessId", "callLogId", "createdAt");

-- CreateIndex
CREATE INDEX "AppointmentVerification_expiresAt_idx" ON "AppointmentVerification"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "AppointmentVerification_id_businessId_callLogId_key" ON "AppointmentVerification"("id", "businessId", "callLogId");

-- CreateIndex
CREATE UNIQUE INDEX "AppointmentChange_actionId_businessId_key" ON "AppointmentChange"("actionId", "businessId");

-- CreateIndex
CREATE UNIQUE INDEX "AppointmentChange_appointmentId_businessId_revision_key" ON "AppointmentChange"("appointmentId", "businessId", "revision");

-- AddForeignKey
ALTER TABLE "AppointmentSlot" ADD CONSTRAINT "AppointmentSlot_callLogId_businessId_fkey" FOREIGN KEY ("callLogId", "businessId") REFERENCES "CallLog"("id", "businessId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentSlot" ADD CONSTRAINT "AppointmentSlot_versionId_businessId_fkey" FOREIGN KEY ("versionId", "businessId") REFERENCES "ConfigurationVersion"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentSlot" ADD CONSTRAINT "AppointmentSlot_appointmentId_businessId_fkey" FOREIGN KEY ("appointmentId", "businessId") REFERENCES "Appointment"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentSlotService" ADD CONSTRAINT "AppointmentSlotService_slotId_businessId_versionId_fkey" FOREIGN KEY ("slotId", "businessId", "versionId") REFERENCES "AppointmentSlot"("id", "businessId", "versionId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentSlotService" ADD CONSTRAINT "AppointmentSlotService_versionId_businessId_serviceId_fkey" FOREIGN KEY ("versionId", "businessId", "serviceId") REFERENCES "ServiceProfile"("versionId", "businessId", "serviceId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentAction" ADD CONSTRAINT "AppointmentAction_callLogId_businessId_fkey" FOREIGN KEY ("callLogId", "businessId") REFERENCES "CallLog"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentAction" ADD CONSTRAINT "AppointmentAction_versionId_businessId_fkey" FOREIGN KEY ("versionId", "businessId") REFERENCES "ConfigurationVersion"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentAction" ADD CONSTRAINT "action_slot_binding" FOREIGN KEY ("slotId", "businessId", "callLogId", "versionId", "publicationRevision") REFERENCES "AppointmentSlot"("id", "businessId", "callLogId", "versionId", "publicationRevision") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentAction" ADD CONSTRAINT "AppointmentAction_appointmentId_businessId_fkey" FOREIGN KEY ("appointmentId", "businessId") REFERENCES "Appointment"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentAction" ADD CONSTRAINT "AppointmentAction_grantId_businessId_callLogId_fkey" FOREIGN KEY ("grantId", "businessId", "callLogId") REFERENCES "AppointmentVerification"("id", "businessId", "callLogId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentVerification" ADD CONSTRAINT "AppointmentVerification_callLogId_businessId_fkey" FOREIGN KEY ("callLogId", "businessId") REFERENCES "CallLog"("id", "businessId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentVerification" ADD CONSTRAINT "AppointmentVerification_customerId_businessId_fkey" FOREIGN KEY ("customerId", "businessId") REFERENCES "Customer"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentChange" ADD CONSTRAINT "AppointmentChange_appointmentId_businessId_fkey" FOREIGN KEY ("appointmentId", "businessId") REFERENCES "Appointment"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentChange" ADD CONSTRAINT "AppointmentChange_actionId_businessId_fkey" FOREIGN KEY ("actionId", "businessId") REFERENCES "AppointmentAction"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentServiceItem" ADD CONSTRAINT "AppointmentServiceItem_appointmentId_businessId_fkey" FOREIGN KEY ("appointmentId", "businessId") REFERENCES "Appointment"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentServiceItem" ADD CONSTRAINT "AppointmentServiceItem_serviceId_businessId_fkey" FOREIGN KEY ("serviceId", "businessId") REFERENCES "Service"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;
DO $$
DECLARE
    table_name text;
    role_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['AppointmentAction','AppointmentSlot','AppointmentVerification','AppointmentChange','AppointmentServiceItem','AppointmentSlotService'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', table_name);
        FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
                EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
            END IF;
        END LOOP;
    END LOOP;
END $$;


UPDATE "Appointment" a SET "reservedStart"=b."reservedStart","reservedEnd"=b."reservedEnd"
FROM "BookingAttempt" b WHERE a."businessId"=b."businessId" AND a."bookingRequestId"=b."bookingRequestId";
INSERT INTO "AppointmentServiceItem" ("businessId","appointmentId","serviceId","name")
SELECT a."businessId",a.id,a."serviceId",s.name FROM "Appointment" a JOIN "Service" s ON s.id=a."serviceId" AND s."businessId"=a."businessId";
CREATE UNIQUE INDEX "one_unresolved_change" ON "AppointmentAction" ("businessId","appointmentId")
WHERE kind IN ('RESCHEDULE_APPOINTMENT','CANCEL_APPOINTMENT') AND state IN ('EXECUTING','UNCERTAIN','REVIEW');

ALTER TABLE "AppointmentVerification" ADD CONSTRAINT "verification_attempts" CHECK (attempts BETWEEN 0 AND 5);
ALTER TABLE "AppointmentAction" ADD CONSTRAINT "confirmed_provider_dispatch" CHECK (state NOT IN ('EXECUTING','UNCERTAIN','COMPLETED') OR evidence IS NOT NULL);
ALTER TABLE "AppointmentSlot" ADD CONSTRAINT "slot_interval" CHECK ("endTime">"startTime");
ALTER TABLE "Appointment" ADD CONSTRAINT "valid_revision" CHECK (revision>0);

CREATE UNIQUE INDEX "CallLog_retellCallId_businessId_key" ON "CallLog" ("retellCallId","businessId");
ALTER TABLE "SmsNotification" ADD CONSTRAINT "SmsNotification_retellCallId_businessId_fkey"
FOREIGN KEY ("retellCallId","businessId") REFERENCES "CallLog" ("retellCallId","businessId") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
