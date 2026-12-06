-- CreateTable
CREATE TABLE "PricingContext" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "callLogId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "publicationRevision" INTEGER NOT NULL,
    "pricingDate" TEXT NOT NULL,
    "areaFingerprint" TEXT,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PricingContext_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PricingContextService" (
    "contextId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,

    CONSTRAINT "PricingContextService_pkey" PRIMARY KEY ("contextId","businessId","versionId","serviceId")
);

-- CreateTable
CREATE TABLE "Estimate" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "callLogId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "publicationRevision" INTEGER NOT NULL,
    "contextId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "rawInputs" JSONB NOT NULL,
    "resolvedInputs" JSONB NOT NULL,
    "assumptions" JSONB NOT NULL,
    "sources" JSONB NOT NULL,
    "policy" JSONB NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "taxStatus" TEXT NOT NULL,
    "baseSubtotalLow" DECIMAL(38,8) NOT NULL,
    "baseSubtotalHigh" DECIMAL(38,8) NOT NULL,
    "adjustedSubtotalLow" DECIMAL(38,8) NOT NULL,
    "adjustedSubtotalHigh" DECIMAL(38,8) NOT NULL,
    "minimumAdjustmentLow" DECIMAL(38,8) NOT NULL,
    "minimumAdjustmentHigh" DECIMAL(38,8) NOT NULL,
    "netLow" DECIMAL(38,8) NOT NULL,
    "netHigh" DECIMAL(38,8) NOT NULL,
    "taxLow" DECIMAL(38,8) NOT NULL,
    "taxHigh" DECIMAL(38,8) NOT NULL,
    "grossLow" DECIMAL(38,8) NOT NULL,
    "grossHigh" DECIMAL(38,8) NOT NULL,
    "totalLow" DECIMAL(38,8) NOT NULL,
    "totalHigh" DECIMAL(38,8) NOT NULL,
    "nonBinding" BOOLEAN NOT NULL DEFAULT true,
    "requiresStaffReview" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Estimate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EstimateLine" (
    "estimateId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "contextId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "rateId" TEXT NOT NULL,
    "quantity" DECIMAL(20,8),
    "unit" TEXT,
    "lowRate" DECIMAL(20,8) NOT NULL,
    "highRate" DECIMAL(20,8) NOT NULL,
    "baseLow" DECIMAL(38,8) NOT NULL,
    "baseHigh" DECIMAL(38,8) NOT NULL,
    "amountLow" DECIMAL(38,8) NOT NULL,
    "amountHigh" DECIMAL(38,8) NOT NULL,
    "details" JSONB NOT NULL,

    CONSTRAINT "EstimateLine_pkey" PRIMARY KEY ("estimateId","serviceId","rateId")
);

-- CreateIndex
CREATE INDEX "PricingContext_businessId_callLogId_idx" ON "PricingContext"("businessId", "callLogId");

-- CreateIndex
CREATE INDEX "PricingContext_versionId_businessId_idx" ON "PricingContext"("versionId", "businessId");

-- CreateIndex
CREATE INDEX "PricingContext_expiresAt_idx" ON "PricingContext"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "PricingContext_id_businessId_versionId_key" ON "PricingContext"("id", "businessId", "versionId");

-- CreateIndex
CREATE UNIQUE INDEX "PricingContext_binding_key" ON "PricingContext"("id", "businessId", "versionId", "callLogId", "publicationRevision");

-- CreateIndex
CREATE INDEX "PricingContextService_versionId_businessId_serviceId_idx" ON "PricingContextService"("versionId", "businessId", "serviceId");

-- CreateIndex
CREATE INDEX "Estimate_businessId_createdAt_idx" ON "Estimate"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "Estimate_contextId_idx" ON "Estimate"("contextId");

-- CreateIndex
CREATE UNIQUE INDEX "Estimate_id_businessId_key" ON "Estimate"("id", "businessId");

-- CreateIndex
CREATE UNIQUE INDEX "Estimate_line_binding_key" ON "Estimate"("id", "businessId", "versionId", "contextId");

-- CreateIndex
CREATE UNIQUE INDEX "Estimate_businessId_callLogId_requestId_key" ON "Estimate"("businessId", "callLogId", "requestId");

-- CreateIndex
CREATE INDEX "EstimateLine_scope_idx" ON "EstimateLine"("contextId", "businessId", "versionId", "serviceId");

-- AddForeignKey
ALTER TABLE "PricingContext" ADD CONSTRAINT "PricingContext_callLogId_businessId_fkey" FOREIGN KEY ("callLogId", "businessId") REFERENCES "CallLog"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PricingContext" ADD CONSTRAINT "PricingContext_versionId_businessId_fkey" FOREIGN KEY ("versionId", "businessId") REFERENCES "ConfigurationVersion"("id", "businessId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PricingContextService" ADD CONSTRAINT "PricingContextService_contextId_businessId_versionId_fkey" FOREIGN KEY ("contextId", "businessId", "versionId") REFERENCES "PricingContext"("id", "businessId", "versionId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PricingContextService" ADD CONSTRAINT "PricingContextService_versionId_businessId_serviceId_fkey" FOREIGN KEY ("versionId", "businessId", "serviceId") REFERENCES "ServiceProfile"("versionId", "businessId", "serviceId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Estimate" ADD CONSTRAINT "Estimate_context_binding_fkey" FOREIGN KEY ("contextId", "businessId", "versionId", "callLogId", "publicationRevision") REFERENCES "PricingContext"("id", "businessId", "versionId", "callLogId", "publicationRevision") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EstimateLine" ADD CONSTRAINT "EstimateLine_estimate_binding_fkey" FOREIGN KEY ("estimateId", "businessId", "versionId", "contextId") REFERENCES "Estimate"("id", "businessId", "versionId", "contextId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EstimateLine" ADD CONSTRAINT "EstimateLine_context_service_fkey" FOREIGN KEY ("contextId", "businessId", "versionId", "serviceId") REFERENCES "PricingContextService"("contextId", "businessId", "versionId", "serviceId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Estimate" ADD CONSTRAINT "Estimate_non_binding_review_check" CHECK ("nonBinding" AND "requiresStaffReview");
ALTER TABLE "Estimate" ADD CONSTRAINT "Estimate_tax_status_check" CHECK ("taxStatus" IN ('included', 'excluded'));
ALTER TABLE "Estimate" ADD CONSTRAINT "Estimate_totals_check" CHECK (
    "totalLow" >= 0 AND "totalHigh" >= "totalLow"
    AND "taxLow" >= 0 AND "taxHigh" >= "taxLow"
    AND "netLow" + "taxLow" = "grossLow" AND "netHigh" + "taxHigh" = "grossHigh"
    AND (("taxStatus" = 'included' AND "totalLow" = "grossLow" AND "totalHigh" = "grossHigh")
         OR ("taxStatus" = 'excluded' AND "totalLow" = "netLow" AND "totalHigh" = "netHigh"))
);

DO $$
DECLARE
    table_name text;
    role_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['PricingContext', 'PricingContextService', 'Estimate', 'EstimateLine'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', table_name);
        FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
                EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', table_name, role_name);
            END IF;
        END LOOP;
    END LOOP;
END $$;

