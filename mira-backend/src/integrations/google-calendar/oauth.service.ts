import { createHash } from 'node:crypto';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { Env } from '../../config/env.js';
import type { BookingLock } from '../../types/domain.js';
import type { Principal } from '../../middleware/auth.js';
import { newSecret, secretHash, unauthorized } from '../../middleware/auth.js';
import { AppError, calendarUnavailable } from '../../utils/errors.js';
import { TokenEncryption } from './encryption.js';
import { GOOGLE_SCOPES, type GoogleOAuthProvider } from './oauth.provider.js';

const conflict = () => new AppError('CALENDAR_CONNECTION_CONFLICT', 'Resolve pending bookings or connection changes before continuing.', 409);
export class GoogleConnectionService {
  private encryption: TokenEncryption;
  constructor(private db: PrismaClient, private lock: BookingLock, private provider: GoogleOAuthProvider, private env: Env, private now = () => new Date()) { this.encryption = new TokenEncryption(env); }
  private async connection(businessId: string) {
    if (!await this.db.business.findUnique({ where: { id: businessId }, select: { id: true } })) throw new AppError('BUSINESS_NOT_FOUND', 'Business not found.', 404);
    return this.db.googleCalendarConnection.upsert({ where: { businessId }, create: { businessId, scopes: [] }, update: {} });
  }
  private token(c: Awaited<ReturnType<GoogleConnectionService['connection']>>) {
    if (!c.encryptedToken || !['CONNECTED', 'NOT_SELECTED'].includes(c.status)) throw calendarUnavailable();
    return this.encryption.decrypt(c.encryptedToken, c.businessId, c.id);
  }
  async status(businessId: string) {
    const c = await this.connection(businessId);
    return { status: c.status, account_email: c.accountEmail, calendar_id: c.selectedCalendarId, updated_at: c.updatedAt };
  }
  async connect(businessId: string, principal: Principal) {
    return this.lock.withBusinessLock(businessId, async assertHeld => {
      const c = await this.connection(businessId);
      if (c.status === 'REVOCATION_PENDING') throw conflict();
      // Revalidate after waiting for the business lock.
      await this.validateIssuer(principal);
      const state = newSecret(), verifier = newSecret(), nonce = newSecret();
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const authorizationUrl = this.provider.authorizationUrl(state, challenge, nonce);
      assertHeld();
      await this.db.$transaction(async tx => {
        await tx.googleOAuthState.deleteMany({ where: { expiresAt: { lt: this.now() } } });
        await tx.googleOAuthState.updateMany({ where: { businessId, consumedAt: null }, data: { consumedAt: this.now() } });
        await tx.googleOAuthState.create({ data: { stateHash: secretHash(state), businessId, credentialId: principal.businessId ? principal.credentialId : null, operatorHash: principal.businessId ? null : secretHash(this.env.OPERATOR_API_KEY), version: c.version, encryptedVerifier: this.encryption.encrypt(verifier, businessId, secretHash(state), 'pkce'), nonce, expiresAt: new Date(this.now().getTime() + 600000) } });
      });
      return { authorization_url: authorizationUrl, expires_in: 600 };
    });
  }
  private async validateIssuer(principal: Principal) {
    if (!principal.businessId) return;
    const key = await this.db.businessApiKey.findFirst({ where: { id: principal.credentialId, businessId: principal.businessId, kind: 'management', revokedAt: null } });
    if (!key) throw unauthorized();
  }
  async callback(state: string, code?: string, denied = false) {
    const stateHash = secretHash(state), now = this.now();
    // Claim state in PostgreSQL before any provider calls; a failed exchange requires a fresh flow.
    const claim = await this.db.googleOAuthState.updateMany({ where: { stateHash, consumedAt: null, expiresAt: { gt: now } }, data: { consumedAt: now } });
    if (!claim.count) throw new AppError('INVALID_OAUTH_STATE', 'This connection link is invalid or expired. Start again.', 400);
    const s = await this.db.googleOAuthState.findUniqueOrThrow({ where: { stateHash } });
    return this.lock.withBusinessLock(s.businessId, async assertHeld => {
      const c = await this.connection(s.businessId);
      if (c.version !== s.version || c.status === 'REVOCATION_PENDING') throw conflict();
      if (s.credentialId) await this.validateIssuer({ credentialId: s.credentialId, businessId: s.businessId, permissions: ['management'] });
      else if (s.operatorHash !== secretHash(this.env.OPERATOR_API_KEY)) throw unauthorized();
      if (denied || !code) throw new AppError('GOOGLE_CONSENT_REQUIRED', 'Google consent was not completed. Start again.', 400);
      let grant;
      try { grant = await this.provider.exchange(code, this.encryption.decrypt(s.encryptedVerifier, s.businessId, stateHash, 'pkce'), s.nonce); }
      catch { throw calendarUnavailable(); }
      const required = GOOGLE_SCOPES.filter(scope => !['openid', 'email'].includes(scope));
      if (!required.every(scope => grant.scopes.includes(scope))) throw new AppError('GOOGLE_PERMISSIONS_REQUIRED', 'Grant all requested Calendar permissions and try again.', 400);
      const unresolved = await this.db.bookingAttempt.findMany({ where: { businessId: s.businessId, state: { in: ['PREPARED', 'INSERTING'] } }, select: { googleSubject: true, calendarId: true } });
      if (unresolved.some(a => a.googleSubject && a.googleSubject !== grant.subject)) throw conflict();
      let refresh = grant.refreshToken;
      if (!refresh && c.googleSubject === grant.subject && c.encryptedToken && ['CONNECTED', 'NOT_SELECTED'].includes(c.status)) refresh = this.encryption.decrypt(c.encryptedToken, c.businessId, c.id);
      if (!refresh) throw new AppError('GOOGLE_RECONNECT_REQUIRED', 'Start again and grant offline access.', 400);
      let selected = c.selectedCalendarId;
      if (selected && (!c.googleSubject || c.googleSubject === grant.subject)) {
        try { selected = (await this.provider.calendar(refresh, selected)).id; }
        catch (error) {
          const status = (error as { response?: { status?: number } })?.response?.status;
          if (error instanceof AppError && error.code === 'GOOGLE_CALENDAR_ACCESS_REQUIRED' || [403, 404, 410].includes(status ?? 0)) selected = null;
          else throw calendarUnavailable();
        }
      } else selected = null;
      if (unresolved.some(a => a.calendarId !== selected)) throw conflict();
      if ((selected!==c.selectedCalendarId || grant.subject!==c.googleSubject) && await this.db.appointmentAction.count({
        where:{businessId:s.businessId,state:{in:['EXECUTING','UNCERTAIN','REVIEW']}}})) throw conflict();
      assertHeld();
      await this.db.$transaction(async tx => {
        await tx.googleCalendarConnection.update({ where: { businessId: s.businessId, version: c.version }, data: { googleSubject: grant.subject, accountEmail: grant.email, scopes: grant.scopes, selectedCalendarId: selected, encryptedToken: this.encryption.encrypt(refresh, s.businessId, c.id), status: selected ? 'CONNECTED' : 'NOT_SELECTED', version: { increment: 1 } } });
        // Legacy journals are bound only after live access to the original calendar has been verified.
        await tx.bookingAttempt.updateMany({ where: { businessId: s.businessId, googleSubject: null, calendarId: selected ?? '', state: { in: ['PREPARED', 'INSERTING'] } }, data: { googleSubject: grant.subject } });
        await tx.business.update({ where: { id: s.businessId }, data: { calendarId: selected } });
      });
      return { success: true, message: selected ? 'Google Calendar connected.' : 'Google account connected. Select a calendar using the management API.' };
    });
  }
  async calendars(businessId: string, pageToken?: string) {
    return this.lock.withBusinessLock(businessId, async () => {
      const c = await this.connection(businessId);
      try { return await this.provider.calendars(this.token(c), pageToken); } catch { throw calendarUnavailable(); }
    });
  }
  async select(businessId: string, calendarId: string) {
    return this.lock.withBusinessLock(businessId, async assertHeld => {
      const c = await this.connection(businessId);
      let selected;
      try { selected = await this.provider.calendar(this.token(c), calendarId); } catch { throw calendarUnavailable(); }
      const pending = await this.db.bookingAttempt.count({ where: { businessId, state: { in: ['PREPARED', 'INSERTING'] } } });
      if (selected.id!==c.selectedCalendarId && (pending || await this.db.appointmentAction.count({
        where:{businessId,state:{in:['EXECUTING','UNCERTAIN','REVIEW']}}}))) throw conflict();
      assertHeld();
      await this.db.$transaction(async tx => {
        await tx.googleCalendarConnection.update({ where: { businessId, version: c.version }, data: { selectedCalendarId: selected.id, status: 'CONNECTED', version: { increment: 1 } } });
        await tx.business.update({ where: { id: businessId }, data: { calendarId: selected.id } });
      });
      return { calendar_id: selected.id, status: 'CONNECTED' };
    });
  }
  async disconnect(businessId: string) {
    return this.lock.withBusinessLock(businessId, async assertHeld => {
      const c = await this.connection(businessId);
      assertHeld();
      await this.db.$transaction(async tx => {
        await tx.googleCalendarConnection.update({ where: { businessId, version: c.version }, data: { status: c.encryptedToken ? 'REVOCATION_PENDING' : 'DISCONNECTED', version: { increment: 1 } } });
        await tx.googleOAuthState.updateMany({ where: { businessId, consumedAt: null }, data: { consumedAt: this.now() } });
      });
      if (c.encryptedToken) {
        assertHeld();
        try { await this.provider.revoke(this.encryption.decrypt(c.encryptedToken, businessId, c.id)); }
        catch { throw new AppError('GOOGLE_REVOCATION_PENDING', 'Calendar access is disabled. Retry disconnect to finish Google revocation.', 503); }
      }
      assertHeld();
      await this.db.googleCalendarConnection.update({ where: { businessId, version: c.version + 1 }, data: { status: 'DISCONNECTED', encryptedToken: null } });
      return { status: 'DISCONNECTED' };
    });
  }
}
