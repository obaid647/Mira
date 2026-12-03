import type { Env } from '../../config/env.js';
import { calendarUnavailable } from '../../utils/errors.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { TokenEncryption } from './encryption.js';
export interface GoogleCredentials { clientId: string; clientSecret: string; refreshToken: string; googleSubject?: string; calendarId?: string; onAuthError?: () => Promise<void> }
export interface CalendarCredentialResolver { resolve(businessId: string): Promise<GoogleCredentials> }
export class DatabaseCalendarCredentials implements CalendarCredentialResolver {
  constructor(private env: Env, private db: PrismaClient) {}
  async resolve(businessId: string): Promise<GoogleCredentials> {
    if (!this.env.GOOGLE_CLIENT_ID || !this.env.GOOGLE_CLIENT_SECRET) throw calendarUnavailable();
    const c = await this.db.googleCalendarConnection.findUnique({ where: { businessId } });
    if (!c || c.status !== 'CONNECTED' || !c.encryptedToken || !c.googleSubject || !c.selectedCalendarId) throw calendarUnavailable();
    return { clientId: this.env.GOOGLE_CLIENT_ID, clientSecret: this.env.GOOGLE_CLIENT_SECRET,
      refreshToken: new TokenEncryption(this.env).decrypt(c.encryptedToken, businessId, c.id), googleSubject: c.googleSubject, calendarId: c.selectedCalendarId,
      onAuthError: async () => { await this.db.googleCalendarConnection.updateMany({ where: { businessId, version: c.version, status: 'CONNECTED' }, data: { status: 'REAUTH_REQUIRED' } }); },
    };
  }
}
