import type { PrismaClient } from '../../generated/prisma/client.js';
import type { KnowledgeGapRecord } from '../../types/domain.js';

export class KnowledgeRepository {
  constructor(private db: PrismaClient) {}

  entries(businessId: string, versionId: string, serviceIds: readonly string[]) {
    return this.db.knowledgeEntry.findMany({
      where: { businessId, versionId, version: { approvedAt: { not: null } },
        OR: [{ serviceId: null }, { serviceId: { in: [...serviceIds] } }] },
      select: { questionId: true, question: true, questionAliases: true, answer: true, section: true, paragraph: true, serviceId: true },
      orderBy: { questionId: 'asc' },
    });
  }

  async hasEntries(businessId: string, versionId: string) {
    return !!await this.db.knowledgeEntry.findFirst({
      where: { businessId, versionId, version: { approvedAt: { not: null } },
        OR: [{ serviceId: null }, { profile: { details: { path: ['offered'], equals: true } } }] },
      select: { questionId: true },
    });
  }

  async recordGap(gap: KnowledgeGapRecord) {
    await this.db.knowledgeGap.createMany({ data: gap, skipDuplicates: true });
  }

  listGaps(businessId: string, limit: number) {
    return this.db.knowledgeGap.findMany({
      where: { businessId },
      select: { id: true, versionId: true, serviceId: true, reason: true, questionSummary: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit,
    });
  }
}
