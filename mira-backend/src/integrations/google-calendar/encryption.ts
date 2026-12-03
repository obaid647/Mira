import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Env } from '../../config/env.js';
import { calendarUnavailable } from '../../utils/errors.js';

export class TokenEncryption {
  private keys: Record<string, string>;
  private active: string;
  constructor(env: Env) {
    this.keys = JSON.parse(env.GOOGLE_TOKEN_ENCRYPTION_KEYS ?? '{}') as Record<string, string>;
    this.active = env.GOOGLE_TOKEN_ACTIVE_KEY_ID ?? '';
  }
  encrypt(value: string, businessId: string, identity: string, purpose = 'refresh'): string {
    try {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from(this.keys[this.active]!, 'base64'), iv, { authTagLength: 16 });
      cipher.setAAD(Buffer.from(JSON.stringify([businessId, identity, purpose])));
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return JSON.stringify({ keyId: this.active, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') });
    } catch { throw calendarUnavailable(); }
  }
  decrypt(envelope: string, businessId: string, identity: string, purpose = 'refresh'): string {
    try {
      const e = JSON.parse(envelope) as { keyId: string; iv: string; tag: string; ciphertext: string };
      if (!Object.hasOwn(this.keys, e.keyId)) throw new Error();
      const iv = Buffer.from(e.iv, 'base64'), tag = Buffer.from(e.tag, 'base64');
      if (iv.length !== 12 || tag.length !== 16) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', Buffer.from(this.keys[e.keyId]!, 'base64'), iv, { authTagLength: 16 });
      decipher.setAAD(Buffer.from(JSON.stringify([businessId, identity, purpose])));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(Buffer.from(e.ciphertext, 'base64')), decipher.final()]).toString('utf8');
    } catch { throw calendarUnavailable(); }
  }
}
