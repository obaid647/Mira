import 'dotenv/config';
import { businessArgument } from './business-argument.js';
const businessId = businessArgument();
if (!process.env.OPERATOR_API_KEY) throw new Error('Configure OPERATOR_API_KEY.');
const origin = process.env.MIRA_API_ORIGIN ?? 'http://localhost:3000';
const url = new URL(origin);
if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use HTTPS for a remote API.');
try {
  const response = await fetch(new URL(`/api/businesses/${encodeURIComponent(businessId)}/google-calendar/connect`, url), { method: 'POST', headers: { 'x-operator-key': process.env.OPERATOR_API_KEY }, signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error();
  const result = await response.json() as { authorization_url: string };
  console.log('Open this private, single-use link within ten minutes:\n' + result.authorization_url);
} catch { console.error('Could not start OAuth. Check the running API, business ID, operator credential and Google configuration.'); process.exitCode = 1; }
