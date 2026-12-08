import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';

export interface PendingSms { id: string; recipient: string; body: string }
export interface SmsResult {
  state: 'ACCEPTED' | 'FAILED' | 'UNKNOWN'; twilioSid?: string; errorCode?: string;
}
export interface NotificationStore {
  claimNext(): Promise<PendingSms | null>;
  complete(id: string, result: SmsResult): Promise<void>;
}

export class NotificationRepository implements NotificationStore {
  constructor(private db: PrismaClient) {}
  async claimNext(): Promise<PendingSms | null> {
    // Use Prisma's schema-aware queries; raw SQL would use the connection's search_path.
    const ready: Prisma.SmsNotificationWhereInput = {
      state: 'PENDING', eventKey:'booking-confirmation', appointment: { status: 'CONFIRMED' },
      OR: [{ retellCallId: null }, { call: { lifecycleRank: { gte: 2 } } }],
    };
    const row = await this.db.smsNotification.findFirst({ where: ready, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, recipient: true, body: true } });
    if (!row) return null;
    // Compare-and-set rechecks readiness. Only one process can change PENDING to CLAIMED.
    const claimed = await this.db.smsNotification.updateMany({ where: { ...ready, id: row.id }, data: { state: 'CLAIMED', claimedAt: new Date() } });
    return claimed.count === 1 ? row : null;
  }
  async complete(id: string, result: SmsResult) {
    await this.db.smsNotification.updateMany({ where: { id, state: 'CLAIMED' }, data: { ...result, completedAt: new Date() } });
  }
}
