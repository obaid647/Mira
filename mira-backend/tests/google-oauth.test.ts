import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OfficialGoogleOAuth, GOOGLE_SCOPES } from '../src/integrations/google-calendar/oauth.provider.js';
import { testEnv } from './helpers.js';

const mock = vi.hoisted(() => ({ generateAuthUrl: vi.fn(), getToken: vi.fn(), verifyIdToken: vi.fn(), revokeToken: vi.fn(), list: vi.fn(), get: vi.fn() }));
vi.mock('google-auth-library', () => ({ OAuth2Client: class {
  transporter = { defaults: {} }; setCredentials() {}
  generateAuthUrl = mock.generateAuthUrl; getToken = mock.getToken; verifyIdToken = mock.verifyIdToken; revokeToken = mock.revokeToken;
} }));
vi.mock('googleapis/build/src/apis/calendar/index.js', () => ({ calendar: () => ({ calendarList: { list: mock.list, get: mock.get } }) }));
describe('Google OAuth provider contract', () => {
  const provider = () => new OfficialGoogleOAuth({ ...testEnv(), GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret' });
  beforeEach(() => vi.resetAllMocks());
  it('requests offline consent, required scopes, state, PKCE and nonce', () => {
    mock.generateAuthUrl.mockReturnValue('https://accounts.google.com/oauth');
    const url = new URL(provider().authorizationUrl('state', 'challenge', 'nonce'));
    expect(url.searchParams.get('code_challenge_method')).toBe('S256'); expect(url.searchParams.get('code_challenge')).toBe('challenge'); expect(url.searchParams.get('nonce')).toBe('nonce');
    expect(mock.generateAuthUrl).toHaveBeenCalledWith({ access_type: 'offline', prompt: 'consent', scope: GOOGLE_SCOPES, state: 'state' });
  });
  it('exchanges the code using its PKCE verifier and validates Google subject, nonce and verified email', async () => {
    mock.getToken.mockResolvedValue({ tokens: { id_token: 'signed', refresh_token: 'refresh', scope: GOOGLE_SCOPES.join(' ') } });
    mock.verifyIdToken.mockResolvedValue({ getPayload: () => ({ sub: 'subject', email: 'user@example.test', email_verified: true, nonce: 'nonce' }) });
    expect(await provider().exchange('code', 'verifier', 'nonce')).toMatchObject({ subject: 'subject', refreshToken: 'refresh', scopes: GOOGLE_SCOPES });
    expect(mock.getToken).toHaveBeenCalledWith({ code: 'code', codeVerifier: 'verifier' }); expect(mock.verifyIdToken).toHaveBeenCalledWith({ idToken: 'signed', audience: 'client' });
    await expect(provider().exchange('code', 'verifier', 'wrong-nonce')).rejects.toMatchObject({ code: 'CALENDAR_UNAVAILABLE' });
    mock.verifyIdToken.mockResolvedValue({ getPayload: () => ({ sub: 'subject', email_verified: false, nonce: 'nonce' }) });
    await expect(provider().exchange('code', 'verifier', 'nonce')).rejects.toThrow();
  });
  it('filters calendar access and preserves pagination and canonical selection', async () => {
    mock.list.mockResolvedValue({ data: { items: [{ id: 'reader', accessRole: 'reader' }, { id: 'deleted', accessRole: 'owner', deleted: true }, { id: 'write', accessRole: 'writer' }], nextPageToken: 'next' } });
    expect(await provider().calendars('refresh', 'page')).toEqual({ calendars: [{ id: 'write', name: 'write', timezone: null }], nextPageToken: 'next' });
    expect(mock.list.mock.calls[0]![0]).toEqual({ minAccessRole: 'writer', maxResults: 100, pageToken: 'page' });
    mock.get.mockResolvedValueOnce({ data: { id: 'canonical', accessRole: 'owner' } });
    expect((await provider().calendar('refresh', 'primary')).id).toBe('canonical');
    mock.get.mockResolvedValueOnce({ data: { id: 'reader', accessRole: 'reader' } });
    await expect(provider().calendar('refresh', 'reader')).rejects.toThrow();
  });
  it('accepts already-revoked grants while preserving retryable revocation failures', async () => {
    mock.revokeToken.mockRejectedValueOnce({ response: { status: 400, data: { error: 'invalid_token' } } });
    await expect(provider().revoke('expired')).resolves.toBeUndefined();
    mock.revokeToken.mockRejectedValueOnce({ response: { status: 503 } }); await expect(provider().revoke('refresh')).rejects.toBeDefined();
  });
});
