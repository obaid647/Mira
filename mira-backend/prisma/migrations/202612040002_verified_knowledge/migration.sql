ALTER TABLE "Business" ADD COLUMN "publicationRevision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "CallLog" ADD COLUMN "publicationRevision" INTEGER;
ALTER TABLE "KnowledgeEntry" ADD COLUMN "questionAliases" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE TYPE "KnowledgeGapReason" AS ENUM ('MISSING', 'CONFLICT', 'UNAVAILABLE', 'UNSUPPORTED');

CREATE TABLE "KnowledgeGap" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "serviceId" TEXT,
    "reason" "KnowledgeGapReason" NOT NULL,
    "questionSummary" TEXT,
    "fingerprint" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "KnowledgeGap_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "KnowledgeGap_versionId_businessId_fkey" FOREIGN KEY ("versionId", "businessId") REFERENCES "ConfigurationVersion"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "KnowledgeGap_versionId_businessId_serviceId_fkey" FOREIGN KEY ("versionId", "businessId", "serviceId") REFERENCES "ServiceProfile"("versionId", "businessId", "serviceId") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "KnowledgeGap_businessId_fingerprint_key" ON "KnowledgeGap"("businessId", "fingerprint");
CREATE INDEX "KnowledgeGap_businessId_createdAt_idx" ON "KnowledgeGap"("businessId", "createdAt");

ALTER TABLE "KnowledgeGap" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "KnowledgeGap" FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE "KnowledgeGap" FROM %I', role_name);
    END IF;
  END LOOP;
END $$;
