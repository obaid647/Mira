CREATE TYPE "SmsState" AS ENUM ('PENDING', 'CLAIMED', 'ACCEPTED', 'FAILED', 'UNKNOWN');

CREATE TABLE "SmsNotification" (
  "id" TEXT NOT NULL,
  "appointmentId" TEXT NOT NULL,
  "businessId" TEXT NOT NULL,
  "eventKey" TEXT NOT NULL,
  "recipient" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "retellCallId" TEXT,
  "state" "SmsState" NOT NULL DEFAULT 'PENDING',
  "twilioSid" TEXT,
  "errorCode" TEXT,
  "claimedAt" TIMESTAMPTZ(3),
  "completedAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SmsNotification_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SmsNotification_appointmentId_businessId_fkey" FOREIGN KEY ("appointmentId", "businessId") REFERENCES "Appointment"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "SmsNotification_appointmentId_eventKey_key" ON "SmsNotification"("appointmentId", "eventKey");
CREATE INDEX "SmsNotification_state_createdAt_idx" ON "SmsNotification"("state", "createdAt");
