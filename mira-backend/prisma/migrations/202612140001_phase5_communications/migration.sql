-- CreateEnum
CREATE TYPE "FollowUpState" AS ENUM ('PENDING', 'ACKNOWLEDGED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AppointmentOperation" ADD VALUE 'CREATE_LEAD';
ALTER TYPE "AppointmentOperation" ADD VALUE 'REQUEST_STAFF_FOLLOWUP';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "SmsState" ADD VALUE 'SCHEDULED';
ALTER TYPE "SmsState" ADD VALUE 'DELIVERED';
ALTER TYPE "SmsState" ADD VALUE 'UNDELIVERED';
ALTER TYPE "SmsState" ADD VALUE 'SUPPRESSED';

-- DropIndex
DROP INDEX "SmsNotification_state_createdAt_idx";

-- DropIndex
DROP INDEX "SmsNotification_appointmentId_eventKey_key";

-- AlterTable
ALTER TABLE "SmsNotification" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "availableAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "dispatchStartedAt" TIMESTAMPTZ(3),
ADD COLUMN     "fallbackAt" TIMESTAMPTZ(3),
ADD COLUMN     "followUpId" TEXT,
ADD COLUMN     "sender" TEXT,
ADD COLUMN     "submissionId" TEXT,
ALTER COLUMN "appointmentId" DROP NOT NULL;

-- Preserve prior outcomes. Phase 4 pending rows have no verifiable Phase 5 consent.
UPDATE "SmsNotification" SET state = 'INVALIDATED', "errorCode" = 'CONSENT_EVIDENCE_MISSING',
    "completedAt" = CURRENT_TIMESTAMP WHERE state = 'PENDING';
UPDATE "SmsNotification" SET state = 'UNKNOWN', "errorCode" = 'SUBMISSION_OUTCOME_UNKNOWN',
    "completedAt" = CURRENT_TIMESTAMP WHERE state = 'CLAIMED';
UPDATE "SmsNotification" SET "availableAt" = "createdAt";
ALTER TABLE "SmsNotification" ADD CONSTRAINT "sms_one_target"
    CHECK (num_nonnulls("appointmentId", "followUpId") = 1);

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN     "assistanceReason" TEXT,
ADD COLUMN     "callLogId" TEXT,
ADD COLUMN     "estimateId" TEXT,
ADD COLUMN     "serviceLocation" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

UPDATE "Lead" l SET "callLogId" = c.id, "updatedAt" = l."createdAt"
FROM "CallLog" c WHERE l."businessId" = c."businessId" AND l."retellCallId" = c."retellCallId";

-- CreateTable
CREATE TABLE "SmsConsent" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "appointmentId" TEXT,
    "granted" BOOLEAN NOT NULL,
    "source" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SmsConsent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SmsSenderSuppression" (
    "sender" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "blocked" BOOLEAN NOT NULL,
    "providerAt" TIMESTAMPTZ(3),
    "stopSid" TEXT,
    "consentAfter" TIMESTAMPTZ(3) NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SmsSenderSuppression_pkey" PRIMARY KEY ("sender","recipient")
);

-- CreateTable
CREATE TABLE "SmsInboundEvent" (
    "sid" TEXT NOT NULL,
    "sender" TEXT NOT NULL,
    "keyword" TEXT NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SmsInboundEvent_pkey" PRIMARY KEY ("sid")
);

-- CreateTable
CREATE TABLE "SmsProviderEvent" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "notificationId" TEXT NOT NULL,
    "messageSid" TEXT NOT NULL,
    "providerStatus" TEXT NOT NULL,
    "errorCode" TEXT NOT NULL DEFAULT '',
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SmsProviderEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LeadService" (
    "businessId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,

    CONSTRAINT "LeadService_pkey" PRIMARY KEY ("leadId","businessId","serviceId")
);

-- CreateTable
CREATE TABLE "StaffFollowUp" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "callLogId" TEXT NOT NULL,
    "leadId" TEXT,
    "estimateId" TEXT,
    "appointmentId" TEXT,
    "callbackPhone" TEXT,
    "customerName" TEXT,
    "reason" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "serviceLocation" TEXT,
    "fingerprint" TEXT NOT NULL,
    "status" "FollowUpState" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "StaffFollowUp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FollowUpService" (
    "businessId" TEXT NOT NULL,
    "followUpId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,

    CONSTRAINT "FollowUpService_pkey" PRIMARY KEY ("followUpId","businessId","serviceId")
);

-- CreateTable
CREATE TABLE "FollowUpHistory" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "followUpId" TEXT NOT NULL,
    "status" "FollowUpState" NOT NULL,
    "actor" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FollowUpHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CallClassification" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "callLogId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "intents" TEXT[],
    "position" INTEGER NOT NULL,
    "question" TEXT,
    "turnCount" INTEGER,
    "transcriptDigest" TEXT,
    "evidence" TEXT,
    "applied" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CallClassification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TransferApproval" (
    "businessId" TEXT NOT NULL,
    "publicationRevision" INTEGER NOT NULL,
    "agentId" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "verifiedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TransferApproval_pkey" PRIMARY KEY ("businessId")
);

-- CreateIndex
CREATE INDEX "SmsConsent_businessId_recipient_purpose_recordedAt_idx" ON "SmsConsent"("businessId", "recipient", "purpose", "recordedAt");

-- CreateIndex
CREATE UNIQUE INDEX "SmsConsent_businessId_recipient_purpose_sourceKey_key" ON "SmsConsent"("businessId", "recipient", "purpose", "sourceKey");

-- CreateIndex
CREATE INDEX "SmsProviderEvent_businessId_notificationId_idx" ON "SmsProviderEvent"("businessId", "notificationId");

-- CreateIndex
CREATE UNIQUE INDEX "SmsProviderEvent_messageSid_providerStatus_errorCode_key" ON "SmsProviderEvent"("messageSid", "providerStatus", "errorCode");

-- CreateIndex
CREATE INDEX "StaffFollowUp_businessId_status_createdAt_idx" ON "StaffFollowUp"("businessId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "StaffFollowUp_id_businessId_key" ON "StaffFollowUp"("id", "businessId");

-- CreateIndex
CREATE UNIQUE INDEX "StaffFollowUp_businessId_callLogId_fingerprint_key" ON "StaffFollowUp"("businessId", "callLogId", "fingerprint");

-- CreateIndex
CREATE INDEX "FollowUpHistory_businessId_followUpId_createdAt_idx" ON "FollowUpHistory"("businessId", "followUpId", "createdAt");

-- CreateIndex
CREATE INDEX "CallClassification_businessId_callLogId_applied_position_idx" ON "CallClassification"("businessId", "callLogId", "applied", "position");

-- CreateIndex
CREATE UNIQUE INDEX "CallClassification_businessId_callLogId_requestId_key" ON "CallClassification"("businessId", "callLogId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "CallClassification_businessId_callLogId_position_key" ON "CallClassification"("businessId", "callLogId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "SmsNotification_twilioSid_key" ON "SmsNotification"("twilioSid");

-- CreateIndex
CREATE UNIQUE INDEX "SmsNotification_submissionId_key" ON "SmsNotification"("submissionId");

-- CreateIndex
CREATE INDEX "SmsNotification_state_availableAt_idx" ON "SmsNotification"("state", "availableAt");

-- CreateIndex
CREATE INDEX "SmsNotification_sender_recipient_state_idx" ON "SmsNotification"("sender", "recipient", "state");

-- CreateIndex
CREATE UNIQUE INDEX "SmsNotification_id_businessId_key" ON "SmsNotification"("id", "businessId");

-- CreateIndex
CREATE UNIQUE INDEX "appointment_sms_event" ON "SmsNotification"("businessId", "appointmentId", "appointmentRevision", "eventKey", "recipient");

-- CreateIndex
CREATE UNIQUE INDEX "SmsNotification_businessId_followUpId_eventKey_recipient_key" ON "SmsNotification"("businessId", "followUpId", "eventKey", "recipient");

-- CreateIndex
CREATE UNIQUE INDEX "Lead_id_businessId_key" ON "Lead"("id", "businessId");

-- AddForeignKey
ALTER TABLE "SmsNotification" ADD CONSTRAINT "SmsNotification_followUpId_businessId_fkey" FOREIGN KEY ("followUpId", "businessId") REFERENCES "StaffFollowUp"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmsConsent" ADD CONSTRAINT "SmsConsent_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmsConsent" ADD CONSTRAINT "SmsConsent_appointmentId_businessId_fkey" FOREIGN KEY ("appointmentId", "businessId") REFERENCES "Appointment"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmsProviderEvent" ADD CONSTRAINT "SmsProviderEvent_notificationId_businessId_fkey" FOREIGN KEY ("notificationId", "businessId") REFERENCES "SmsNotification"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_callLogId_businessId_fkey" FOREIGN KEY ("callLogId", "businessId") REFERENCES "CallLog"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_estimateId_businessId_fkey" FOREIGN KEY ("estimateId", "businessId") REFERENCES "Estimate"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeadService" ADD CONSTRAINT "LeadService_leadId_businessId_fkey" FOREIGN KEY ("leadId", "businessId") REFERENCES "Lead"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeadService" ADD CONSTRAINT "LeadService_serviceId_businessId_fkey" FOREIGN KEY ("serviceId", "businessId") REFERENCES "Service"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffFollowUp" ADD CONSTRAINT "StaffFollowUp_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffFollowUp" ADD CONSTRAINT "StaffFollowUp_callLogId_businessId_fkey" FOREIGN KEY ("callLogId", "businessId") REFERENCES "CallLog"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffFollowUp" ADD CONSTRAINT "StaffFollowUp_leadId_businessId_fkey" FOREIGN KEY ("leadId", "businessId") REFERENCES "Lead"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffFollowUp" ADD CONSTRAINT "StaffFollowUp_estimateId_businessId_fkey" FOREIGN KEY ("estimateId", "businessId") REFERENCES "Estimate"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffFollowUp" ADD CONSTRAINT "StaffFollowUp_appointmentId_businessId_fkey" FOREIGN KEY ("appointmentId", "businessId") REFERENCES "Appointment"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FollowUpService" ADD CONSTRAINT "FollowUpService_followUpId_businessId_fkey" FOREIGN KEY ("followUpId", "businessId") REFERENCES "StaffFollowUp"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FollowUpService" ADD CONSTRAINT "FollowUpService_serviceId_businessId_fkey" FOREIGN KEY ("serviceId", "businessId") REFERENCES "Service"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FollowUpHistory" ADD CONSTRAINT "FollowUpHistory_followUpId_businessId_fkey" FOREIGN KEY ("followUpId", "businessId") REFERENCES "StaffFollowUp"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CallClassification" ADD CONSTRAINT "CallClassification_callLogId_businessId_fkey" FOREIGN KEY ("callLogId", "businessId") REFERENCES "CallLog"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TransferApproval" ADD CONSTRAINT "TransferApproval_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


DO $$
DECLARE
  table_name text;
  role_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['SmsConsent','SmsSenderSuppression','SmsInboundEvent','SmsProviderEvent','StaffFollowUp','FollowUpHistory','FollowUpService','LeadService','CallClassification','TransferApproval'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', table_name);
    FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END IF;
    END LOOP;
  END LOOP;
END $$;
