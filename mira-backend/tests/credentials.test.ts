import { describe, it, expect, vi } from 'vitest';
import { DatabaseCalendarCredentials } from '../src/integrations/google-calendar/credentials.js';
import { TokenEncryption } from '../src/integrations/google-calendar/encryption.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { testEnv } from './helpers.js';

export const googleTestEnv = () => ({ ...testEnv(), GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret', GOOGLE_TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: Buffer.alloc(32, 9).toString('base64') }), GOOGLE_TOKEN_ACTIVE_KEY_ID: 'v1' });
describe('Encrypted tenant credentials', () => {
  it('uses a fresh nonce and authenticates tenant, connection, purpose, ciphertext and key ID', () => {
    const encryption = new TokenEncryption(googleTestEnv()), first = encryption.encrypt('private-refresh', 'a', 'connection');
    expect(first).not.toContain('private-refresh');
    expect(encryption.encrypt('private-refresh', 'a', 'connection')).not.toBe(first);
    expect(encryption.decrypt(first, 'a', 'connection')).toBe('private-refresh');
    for (const [business, identity, purpose] of [['b', 'connection', 'refresh'], ['a', 'other', 'refresh'], ['a', 'connection', 'pkce']]) expect(() => encryption.decrypt(first, business!, identity!, purpose)).toThrow();
    const parsed = JSON.parse(first); parsed.ciphertext = Buffer.alloc(24).toString('base64');
    expect(() => encryption.decrypt(JSON.stringify(parsed), 'a', 'connection')).toThrow();
    expect(() => encryption.decrypt(first.replace('v1', 'missing'), 'a', 'connection')).toThrow();
    const truncated = JSON.parse(first); truncated.tag = Buffer.from(truncated.tag, 'base64').subarray(0, 4).toString('base64');
    expect(() => encryption.decrypt(JSON.stringify(truncated), 'a', 'connection')).toThrow();
  });
  it('reads older keys while writing with the active key', () => {
    const env = googleTestEnv(), old = new TokenEncryption(env).encrypt('refresh', 'a', 'id');
    const encryption = new TokenEncryption({ ...env, GOOGLE_TOKEN_ENCRYPTION_KEYS: JSON.stringify({ ...JSON.parse(env.GOOGLE_TOKEN_ENCRYPTION_KEYS), v2: Buffer.alloc(32, 8).toString('base64') }), GOOGLE_TOKEN_ACTIVE_KEY_ID: 'v2' });
    expect(encryption.decrypt(old, 'a', 'id')).toBe('refresh'); expect(JSON.parse(encryption.encrypt('new', 'a', 'id')).keyId).toBe('v2');
  });
  it('resolves only a connected business and marks only that credential version on authentication failure', async () => {
    const env = googleTestEnv(), findUnique = vi.fn(), updateMany = vi.fn();
    const db = { googleCalendarConnection: { findUnique, updateMany } } as unknown as PrismaClient;
    const row = { id: 'id', businessId: 'a', status: 'CONNECTED', version: 2, googleSubject: 'subject', selectedCalendarId: 'cal', encryptedToken: new TokenEncryption(env).encrypt('refresh', 'a', 'id') };
    findUnique.mockResolvedValue(row);
    const credentials = await new DatabaseCalendarCredentials(env, db).resolve('a');
    expect(credentials.refreshToken).toBe('refresh'); expect(findUnique).toHaveBeenCalledWith({ where: { businessId: 'a' } });
    await credentials.onAuthError!(); expect(updateMany.mock.calls[0]![0].where).toEqual({ businessId: 'a', version: 2, status: 'CONNECTED' });
    for (const status of ['DISCONNECTED', 'REVOCATION_PENDING', 'REAUTH_REQUIRED', 'NOT_SELECTED']) { findUnique.mockResolvedValue({ ...row, status }); await expect(new DatabaseCalendarCredentials(env, db).resolve('a')).rejects.toMatchObject({ code: 'CALENDAR_UNAVAILABLE' }); }
    findUnique.mockResolvedValue({ ...row, businessId: 'b' }); await expect(new DatabaseCalendarCredentials(env, db).resolve('b')).rejects.toMatchObject({ code: 'CALENDAR_UNAVAILABLE' });
  });
});
