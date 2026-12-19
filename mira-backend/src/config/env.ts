import 'dotenv/config';
import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform(v => v === 'true');
const optionalSecret = z.string().trim().transform(v => v || undefined).optional();
const pgUrl = z.url().refine(v => /^postgres(ql)?:/.test(v), 'Must be a PostgreSQL URL');
const configurationEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  CONFIGURATION_ENVIRONMENT: z.enum(['live', 'sandbox']).default('live'),
  DATABASE_URL: pgUrl,
  DATABASE_SSL: bool.default(true),
  DATABASE_CA_BASE64: optionalSecret,
  BOOKING_LOCK_WAIT_MS: z.coerce.number().int().min(0).max(5000).default(2000),
}).superRefine((v, ctx) => {
  if (URL.canParse(v.DATABASE_URL) && new URL(v.DATABASE_URL).port === '6543') {
    ctx.addIssue({ code: 'custom', path: ['DATABASE_URL'], message: 'Use a direct connection or session pooler for advisory locks' });
  }
  if (v.NODE_ENV === 'production' && !v.DATABASE_SSL) ctx.addIssue({ code: 'custom', path: ['DATABASE_SSL'], message: 'Production requires verified TLS' });
});

const envSchema = configurationEnvSchema.safeExtend({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  OPERATOR_API_KEY: z.string().min(32),
  CORS_ORIGINS: z.string().default('').transform(v => v.split(',').map(s => s.trim()).filter(Boolean)),
  DIRECT_URL: pgUrl.optional(),
  RETELL_API_KEY: optionalSecret,
  APPOINTMENT_OTP_SECRET: optionalSecret.pipe(z.string().min(32).optional()),
  APPOINTMENT_VERIFICATION_ORIGIN: optionalSecret.pipe(z.url().refine(value => {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  }, 'Use an HTTPS origin without a trailing slash.').optional()),
  AREA_TOKEN_SECRET: optionalSecret.pipe(z.string().min(32).optional()),
  GOOGLE_CLIENT_ID: optionalSecret,
  GOOGLE_CLIENT_SECRET: optionalSecret,
  GOOGLE_TOKEN_ENCRYPTION_KEYS: optionalSecret,
  GOOGLE_TOKEN_ACTIVE_KEY_ID: optionalSecret,
  GOOGLE_REDIRECT_URI: z.url().default('http://localhost:3000/api/oauth/google/callback'),
  CALENDAR_TIMEOUT_MS: z.coerce.number().int().min(1000).max(15000).default(8000),
  STORE_TRANSCRIPTS: bool.default(false),
  STORE_RECORDINGS: bool.default(false),
  SMS_ENABLED: bool.default(false),
  TWILIO_ACCOUNT_SID: optionalSecret,
  TWILIO_AUTH_TOKEN: optionalSecret,
  TWILIO_PHONE_NUMBER: optionalSecret,
  TWILIO_WEBHOOK_ORIGIN: optionalSecret.pipe(z.url().refine(value => {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && url.origin === value;
  }, 'Use an origin without a trailing slash.').optional()),
}).superRefine((v, ctx) => {
  if (v.SMS_ENABLED) {
    for (const field of ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER'] as const) {
      if (!v[field]) ctx.addIssue({ code: 'custom', path: [field], message: 'Required when SMS_ENABLED=true' });
    }
    if (v.TWILIO_PHONE_NUMBER && !/^\+[1-9]\d{7,14}$/.test(v.TWILIO_PHONE_NUMBER)) ctx.addIssue({ code: 'custom', path: ['TWILIO_PHONE_NUMBER'], message: 'Use an E.164 phone number' });
  }
  if (v.NODE_ENV === 'production' && v.SMS_ENABLED && !v.TWILIO_WEBHOOK_ORIGIN?.startsWith('https://')) {
    ctx.addIssue({ code: 'custom', path: ['TWILIO_WEBHOOK_ORIGIN'], message: 'Production SMS requires an HTTPS webhook origin.' });
  }
  const google = [v.GOOGLE_CLIENT_ID, v.GOOGLE_CLIENT_SECRET, v.GOOGLE_TOKEN_ENCRYPTION_KEYS, v.GOOGLE_TOKEN_ACTIVE_KEY_ID];
  if (google.some(Boolean) && !google.every(Boolean)) ctx.addIssue({ code: 'custom', path: ['GOOGLE_CLIENT_ID'], message: 'Configure Google client credentials and encryption keyring together' });
  if (v.GOOGLE_TOKEN_ENCRYPTION_KEYS) {
    try {
      const keys: unknown = JSON.parse(v.GOOGLE_TOKEN_ENCRYPTION_KEYS);
      if (!keys || typeof keys !== 'object' || Array.isArray(keys) || !Object.hasOwn(keys, v.GOOGLE_TOKEN_ACTIVE_KEY_ID!)) throw new Error();
      for (const key of Object.values(keys)) if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(key) || Buffer.from(key, 'base64').length !== 32) throw new Error();
    } catch { ctx.addIssue({ code: 'custom', path: ['GOOGLE_TOKEN_ENCRYPTION_KEYS'], message: 'Use a JSON keyring of base64-encoded 32-byte keys with a valid active key ID' }); }
  }
  if (v.NODE_ENV === 'production' && !v.GOOGLE_REDIRECT_URI.startsWith('https://')) ctx.addIssue({ code: 'custom', path: ['GOOGLE_REDIRECT_URI'], message: 'Production OAuth requires HTTPS' });
});
export type Env = z.infer<typeof envSchema>;
export function parseEnv(input: NodeJS.ProcessEnv): Env { return envSchema.parse(input); }
export function parseConfigurationEnv(input: NodeJS.ProcessEnv) { return configurationEnvSchema.parse(input); }
