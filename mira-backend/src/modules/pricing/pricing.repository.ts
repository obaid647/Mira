import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { databaseSchema } from '../../config/database.js';
import { contextRequired } from '../configuration/configuration.policy.js';

export type PricingBinding = {
  businessId: string; retellCallId: string; versionId: string; publicationRevision: number; agentId: string;
};
const scopeServices = { services: { select: { serviceId: true }, orderBy: { serviceId: 'asc' } } } as const;
const estimateResult = { id: true, currency: true, totalLow: true, totalHigh: true, taxStatus: true,
  assumptions: true, fingerprint: true } as const;

type ContextInput = Pick<Prisma.PricingContextUncheckedCreateInput, 'pricingDate' | 'areaFingerprint' | 'expiresAt' | 'createdAt'>;
type EstimateInput = Omit<Prisma.EstimateUncheckedCreateInput, 'businessId' | 'versionId' | 'publicationRevision' | 'callLogId' | 'lines'>;
type LineInput = Omit<Prisma.EstimateLineCreateManyInput, 'estimateId' | 'contextId' | 'businessId' | 'versionId'>;

export class PricingRepository {
  private readonly businessTable: Prisma.Sql;

  constructor(private db: PrismaClient, databaseUrl: string) {
    this.businessTable = Prisma.raw('"' + databaseSchema(databaseUrl) + '"."Business"');
  }

  async transaction<T>(binding: PricingBinding, operation: (session: PricingSession) => Promise<T>) {
    return this.db.$transaction(async tx => {
      // Publication and agent routing update this row. Keep their values fixed until the estimate commits.
      const eligible = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM ${this.businessTable}
        WHERE "id" = ${binding.businessId} AND "activeConfigurationId" = ${binding.versionId}
          AND "publicationRevision" = ${binding.publicationRevision} AND "retellAgentId" = ${binding.agentId}
        FOR UPDATE`;
      if (!eligible.length) throw contextRequired();
      const call = await tx.callLog.findFirst({ where: {
        businessId: binding.businessId, retellCallId: binding.retellCallId,
        configurationVersionId: binding.versionId, publicationRevision: binding.publicationRevision,
        businessInformationRetrievedAt: { not: null },
      }, select: { id: true } });
      if (!call) throw contextRequired();
      const { businessId, versionId, publicationRevision } = binding;
      return operation(new PricingSession(tx, { businessId, versionId, publicationRevision, callLogId: call.id }));
    });
  }
}

type EstimateScope = Pick<PricingBinding, 'businessId' | 'versionId' | 'publicationRevision'> & { callLogId: string };
class PricingSession {
  constructor(private tx: Prisma.TransactionClient, private binding: EstimateScope) {}

  async createContext(data: ContextInput, serviceIds: string[]) {
    const { businessId, versionId } = this.binding;
    const context = await this.tx.pricingContext.create({ data: { ...this.binding, ...data } });
    await this.tx.pricingContextService.createMany({ data: serviceIds.map(serviceId => ({
      contextId: context.id, businessId, versionId, serviceId,
    })) });
    return context;
  }

  getContext(id: string) {
    const { businessId, callLogId } = this.binding;
    return this.tx.pricingContext.findFirst({ where: { id, businessId, callLogId }, include: scopeServices });
  }

  getEstimate(requestId: string) {
    const { businessId, callLogId } = this.binding;
    return this.tx.estimate.findUnique({ where: { businessId_callLogId_requestId: { businessId, callLogId, requestId } },
      select: estimateResult });
  }

  async createEstimate(data: EstimateInput, lines: LineInput[]) {
    const { businessId, versionId } = this.binding;
    const estimate = await this.tx.estimate.create({ data: { ...this.binding, ...data }, select: estimateResult });
    await this.tx.estimateLine.createMany({ data: lines.map(line => ({
      ...line, estimateId: estimate.id, contextId: data.contextId, businessId, versionId,
    })) });
    return estimate;
  }
}
