import { OAuth2Client } from 'google-auth-library';
import { calendar } from 'googleapis/build/src/apis/calendar/index.js';
import type { Env } from '../../config/env.js';
import { AppError, calendarUnavailable } from '../../utils/errors.js';

export const GOOGLE_SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.events.freebusy', 'https://www.googleapis.com/auth/calendar.calendarlist.readonly'];
export interface OAuthGrant { subject: string; email: string | null; scopes: string[]; refreshToken?: string }
export interface WritableCalendar { id: string; name: string; timezone: string | null }
export interface GoogleOAuthProvider {
  authorizationUrl(state: string, challenge: string, nonce: string): string;
  exchange(code: string, verifier: string, nonce: string): Promise<OAuthGrant>;
  calendars(refreshToken: string, pageToken?: string): Promise<{ calendars: WritableCalendar[]; nextPageToken: string | null }>;
  calendar(refreshToken: string, id: string): Promise<WritableCalendar>;
  revoke(refreshToken: string): Promise<void>;
}
export class OfficialGoogleOAuth implements GoogleOAuthProvider {
  constructor(private env: Env) {}
  private auth(refreshToken?: string) {
    if (!this.env.GOOGLE_CLIENT_ID || !this.env.GOOGLE_CLIENT_SECRET) throw calendarUnavailable();
    const auth = new OAuth2Client(this.env.GOOGLE_CLIENT_ID, this.env.GOOGLE_CLIENT_SECRET, this.env.GOOGLE_REDIRECT_URI);
    auth.transporter.defaults = { ...auth.transporter.defaults, timeout: this.env.CALENDAR_TIMEOUT_MS, retry: false };
    if (refreshToken) auth.setCredentials({ refresh_token: refreshToken });
    return auth;
  }
  authorizationUrl(state: string, challenge: string, nonce: string) {
    const url = new URL(this.auth().generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: GOOGLE_SCOPES, state }));
    url.searchParams.set('code_challenge', challenge); url.searchParams.set('code_challenge_method', 'S256'); url.searchParams.set('nonce', nonce);
    return url.toString();
  }
  async exchange(code: string, verifier: string, nonce: string): Promise<OAuthGrant> {
    const auth = this.auth(), { tokens } = await auth.getToken({ code, codeVerifier: verifier });
    if (!tokens.id_token) throw calendarUnavailable();
    const identity = (await auth.verifyIdToken({ idToken: tokens.id_token, audience: this.env.GOOGLE_CLIENT_ID })).getPayload();
    if (!identity?.sub || (identity as typeof identity & { nonce?: string }).nonce !== nonce || !identity.email_verified) throw calendarUnavailable();
    return { subject: identity.sub, email: identity.email ?? null, scopes: (tokens.scope ?? '').split(' '), refreshToken: tokens.refresh_token ?? undefined };
  }
  async calendars(refreshToken: string, pageToken?: string) {
    const { data } = await calendar({ version: 'v3', auth: this.auth(refreshToken) }).calendarList.list({ minAccessRole: 'writer', maxResults: 100, pageToken }, { timeout: this.env.CALENDAR_TIMEOUT_MS, retry: false });
    return { calendars: (data.items ?? []).filter(e => e.id && ['writer', 'owner'].includes(e.accessRole ?? '') && !e.deleted).map(e => ({ id: e.id!, name: e.summary ?? e.id!, timezone: e.timeZone ?? null })), nextPageToken: data.nextPageToken ?? null };
  }
  async calendar(refreshToken: string, id: string) {
    const { data } = await calendar({ version: 'v3', auth: this.auth(refreshToken) }).calendarList.get({ calendarId: id }, { timeout: this.env.CALENDAR_TIMEOUT_MS, retry: false });
    if (!data.id || data.deleted || !['owner', 'writer'].includes(data.accessRole ?? '')) throw new AppError('GOOGLE_CALENDAR_ACCESS_REQUIRED', 'Choose a calendar with write access.', 400);
    return { id: data.id, name: data.summary ?? data.id, timezone: data.timeZone ?? null };
  }
  async revoke(refreshToken: string) {
    try { await this.auth().revokeToken(refreshToken); }
    catch (error) {
      const response = (error as { response?: { status?: number; data?: { error?: string } } })?.response;
      // Already-revoked grants must not trap the business in REVOCATION_PENDING.
      if (response?.status === 400 && response.data?.error === 'invalid_token') return;
      throw error;
    }
  }
}
