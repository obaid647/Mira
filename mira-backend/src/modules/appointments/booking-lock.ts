import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { BookingLock } from '../../types/domain.js';
import { AppError } from '../../utils/errors.js';
export function advisoryKey(value: string): string { return createHash('sha256').update(value).digest().readBigInt64BE().toString(); }
export class PostgresBookingLock implements BookingLock {
  constructor(private pool: Pool, private waitMs: number) {}
  async withLock<T>(calendarId: string, operation: (assertHeld: () => void) => Promise<T>): Promise<T> {
    return this.session('calendar:' + calendarId, assertHeld => operation(assertHeld));
  }
  async withBusinessLock<T>(businessId: string, operation: (assertHeld: () => void, calendarLock: <R>(calendarId: string, fn: (assertHeld: () => void) => Promise<R>) => Promise<R>) => Promise<T>): Promise<T> {
    return this.session('business:' + businessId, operation);
  }
  private async session<T>(resource: string, operation: (assertHeld: () => void, calendarLock: <R>(calendarId: string, fn: (assertHeld: () => void) => Promise<R>) => Promise<R>) => Promise<T>): Promise<T> {
    let client: PoolClient;
    try { client = await this.pool.connect(); } catch { throw new AppError('BOOKING_FAILED', 'Booking is temporarily unavailable.', 503); }
    let held = false;
    let broken = false;
    const onError = () => { broken = true; };
    client.on('error', onError);
    const keys: string[] = [];
    const assertHeld = () => { if (broken || !held) throw new AppError('BOOKING_RECONCILIATION_REQUIRED', 'I cannot confirm that booking yet. Please leave a message.', 503); };
    const acquire = async (resource: string) => {
      const key = advisoryKey(resource);
      const deadline = Date.now() + this.waitMs;
      do {
        let result;
        try { result = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS locked', [key]); }
        catch { broken = true; throw new AppError('BOOKING_FAILED', 'Booking is temporarily unavailable.', 503); }
        const acquired = result.rows[0]?.locked ?? false;
        if (acquired) { keys.push(key); held = true; break; }
        if (Date.now() >= deadline) throw new AppError('BOOKING_IN_PROGRESS', 'Another booking is being checked. Please try again shortly.', 409);
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (true);
    };
    try {
      await acquire(resource);
      assertHeld();
      const result = await operation(assertHeld, async (calendarId, fn) => { assertHeld(); await acquire('calendar:' + calendarId); assertHeld(); return fn(assertHeld); });
      assertHeld();
      return result;
    } finally {
      if (held && !broken) {
        try { for (const key of keys.reverse()) { const result = await client.query<{ unlocked: boolean }>('SELECT pg_advisory_unlock($1::bigint) AS unlocked', [key]); if (!result.rows[0]?.unlocked) broken = true; } }
        catch { broken = true; }
      }
      client.removeListener('error', onError);
      client.release(broken);
    }
  }
}
