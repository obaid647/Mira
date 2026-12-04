-- CreateEnum
CREATE TYPE "ImportClassification" AS ENUM ('FIXTURE', 'CLIENT');

-- CreateEnum
CREATE TYPE "ImportFileKind" AS ENUM ('WORKBOOK', 'KNOWLEDGE');

-- CreateEnum
CREATE TYPE "ConfigurationAction" AS ENUM ('PUBLISH', 'ROLLBACK');

-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "activeConfigurationId" TEXT;

-- AlterTable
ALTER TABLE "Service" DROP COLUMN "price",
ADD COLUMN     "bookingPolicy" JSONB,
ADD COLUMN     "externalId" TEXT,
ALTER COLUMN "durationMinutes" DROP NOT NULL;

-- AlterTable
ALTER TABLE "CallLog" ADD COLUMN     "configurationVersionId" TEXT;

-- CreateTable
CREATE TABLE "ImportBatch" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "classification" "ImportClassification" NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "diagnostics" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ImportBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ImportSource" (
    "batchId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "kind" "ImportFileKind" NOT NULL,
    "sha256" TEXT NOT NULL,
    "bytes" BYTEA NOT NULL,

    CONSTRAINT "ImportSource_pkey" PRIMARY KEY ("batchId","businessId","kind")
);

-- CreateTable
CREATE TABLE "ConfigurationVersion" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "knowledgeLabel" TEXT,
    "configuration" JSONB NOT NULL,
    "approval" JSONB,
    "approvedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConfigurationVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ServiceProfile" (
    "versionId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "sourceRow" INTEGER NOT NULL,
    "details" JSONB NOT NULL,

    CONSTRAINT "ServiceProfile_pkey" PRIMARY KEY ("versionId","businessId","serviceId")
);

-- CreateTable
CREATE TABLE "KnowledgeEntry" (
    "versionId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "questionId" TEXT NOT NULL,
    "serviceId" TEXT,
    "section" TEXT NOT NULL,
    "paragraph" INTEGER NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT NOT NULL,

    CONSTRAINT "KnowledgeEntry_pkey" PRIMARY KEY ("versionId","businessId","questionId")
);

-- CreateTable
CREATE TABLE "ConfigurationActivation" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "previousVersionId" TEXT,
    "action" "ConfigurationAction" NOT NULL,
    "actor" TEXT NOT NULL,
    "activatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConfigurationActivation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ImportBatch_id_businessId_key" ON "ImportBatch"("id", "businessId");

-- CreateIndex
CREATE UNIQUE INDEX "ImportBatch_businessId_fingerprint_key" ON "ImportBatch"("businessId", "fingerprint");

-- CreateIndex
CREATE UNIQUE INDEX "ConfigurationVersion_id_businessId_key" ON "ConfigurationVersion"("id", "businessId");

-- CreateIndex
CREATE UNIQUE INDEX "ConfigurationVersion_batchId_businessId_key" ON "ConfigurationVersion"("batchId", "businessId");

-- CreateIndex
CREATE UNIQUE INDEX "ConfigurationVersion_businessId_label_key" ON "ConfigurationVersion"("businessId", "label");

-- CreateIndex
CREATE INDEX "ServiceProfile_serviceId_businessId_idx" ON "ServiceProfile"("serviceId", "businessId");

-- CreateIndex
CREATE INDEX "ConfigurationActivation_businessId_activatedAt_idx" ON "ConfigurationActivation"("businessId", "activatedAt");

-- CreateIndex
CREATE INDEX "ConfigurationActivation_versionId_businessId_idx" ON "ConfigurationActivation"("versionId", "businessId");

-- CreateIndex
CREATE UNIQUE INDEX "Service_businessId_externalId_key" ON "Service"("businessId", "externalId");

-- AddForeignKey
ALTER TABLE "Business" ADD CONSTRAINT "Business_activeConfigurationId_id_fkey" FOREIGN KEY ("activeConfigurationId", "id") REFERENCES "ConfigurationVersion"("id", "businessId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "CallLog" ADD CONSTRAINT "CallLog_configurationVersionId_businessId_fkey" FOREIGN KEY ("configurationVersionId", "businessId") REFERENCES "ConfigurationVersion"("id", "businessId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ImportBatch" ADD CONSTRAINT "ImportBatch_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportSource" ADD CONSTRAINT "ImportSource_batchId_businessId_fkey" FOREIGN KEY ("batchId", "businessId") REFERENCES "ImportBatch"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConfigurationVersion" ADD CONSTRAINT "ConfigurationVersion_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConfigurationVersion" ADD CONSTRAINT "ConfigurationVersion_batchId_businessId_fkey" FOREIGN KEY ("batchId", "businessId") REFERENCES "ImportBatch"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProfile" ADD CONSTRAINT "ServiceProfile_versionId_businessId_fkey" FOREIGN KEY ("versionId", "businessId") REFERENCES "ConfigurationVersion"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ServiceProfile" ADD CONSTRAINT "ServiceProfile_serviceId_businessId_fkey" FOREIGN KEY ("serviceId", "businessId") REFERENCES "Service"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeEntry" ADD CONSTRAINT "KnowledgeEntry_versionId_businessId_fkey" FOREIGN KEY ("versionId", "businessId") REFERENCES "ConfigurationVersion"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeEntry" ADD CONSTRAINT "KnowledgeEntry_versionId_businessId_serviceId_fkey" FOREIGN KEY ("versionId", "businessId", "serviceId") REFERENCES "ServiceProfile"("versionId", "businessId", "serviceId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConfigurationActivation" ADD CONSTRAINT "ConfigurationActivation_versionId_businessId_fkey" FOREIGN KEY ("versionId", "businessId") REFERENCES "ConfigurationVersion"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConfigurationActivation" ADD CONSTRAINT "ConfigurationActivation_previousVersionId_businessId_fkey" FOREIGN KEY ("previousVersionId", "businessId") REFERENCES "ConfigurationVersion"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

DO $$
DECLARE table_name text; role_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['ImportBatch', 'ImportSource', 'ConfigurationVersion', 'ServiceProfile', 'KnowledgeEntry', 'ConfigurationActivation'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', table_name);
    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
      END IF;
    END LOOP;
  END LOOP;
END $$;
