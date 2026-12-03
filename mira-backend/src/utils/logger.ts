import pino from 'pino';
export function createLogger(level = 'info') {
  return pino({ level, redact: ['req.headers.authorization', 'req.headers.x-api-key', 'req.headers.x-operator-key', 'req.headers.x-retell-signature', 'password', 'token', 'credentials', 'encryptedToken', 'secretHash', 'secret', 'authorization_url'], base: undefined });
}
