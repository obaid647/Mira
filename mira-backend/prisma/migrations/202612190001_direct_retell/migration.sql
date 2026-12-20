-- Retire outbound appointment and staff messages while preserving delivery history.
UPDATE "SmsNotification"
SET state = 'SUPPRESSED', "errorCode" = 'OPTIONAL_SMS_RETIRED', "completedAt" = CURRENT_TIMESTAMP
WHERE state IN ('PENDING', 'SCHEDULED', 'CLAIMED') AND "dispatchStartedAt" IS NULL;

UPDATE "SmsNotification"
SET state = 'UNKNOWN', "errorCode" = 'SUBMISSION_OUTCOME_UNKNOWN', "completedAt" = CURRENT_TIMESTAMP
WHERE state = 'CLAIMED';

ALTER TABLE "SmsNotification" DROP CONSTRAINT "sms_one_target";
ALTER TABLE "SmsNotification" ADD CONSTRAINT "sms_one_target" CHECK (
  ("eventKey" = 'appointment-verification' AND "retellCallId" IS NOT NULL
    AND num_nonnulls("appointmentId", "followUpId") = 0 AND body = '')
  OR ("eventKey" <> 'appointment-verification' AND num_nonnulls("appointmentId", "followUpId") = 1
    AND state NOT IN ('PENDING', 'SCHEDULED', 'CLAIMED'))
);

-- Keep original structured locations for future reschedules.
UPDATE "AppointmentSlot"
SET scope = (scope - 'area') ||
  CASE WHEN scope #> '{area,location}' IS NOT NULL THEN jsonb_build_object('location', jsonb_build_object(
    'country', scope #>> '{area,location,country}',
    'region', COALESCE(scope #>> '{area,location,region}', ''),
    'city', COALESCE(scope #>> '{area,location,city}', ''),
    'postal_code', COALESCE(scope #>> '{area,location,postal_code}', '')
  )) ELSE '{}'::jsonb END
WHERE scope ? 'area';

-- Retain historical readback evidence. Direct writes record signed confirmation in evidence.
ALTER TABLE "AppointmentAction"
  ALTER COLUMN question DROP NOT NULL,
  ALTER COLUMN "turnCount" DROP NOT NULL,
  ALTER COLUMN "transcriptDigest" DROP NOT NULL;
