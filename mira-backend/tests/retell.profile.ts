import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Client } from 'pg';
import { afterAll, vi } from 'vitest';
import { retellArguments } from '../src/integrations/retell/retell.schemas.js';
import type { AppDependencies } from '../src/app.js';

type Sample = { route: string; status: number; durationMs: number; queries: number; lockMs: number;
  calendarCalls: number; calendarMs: number; responseBytes: number };
const active = new AsyncLocalStorage<Sample>();
const samples: Sample[] = [];
const routes = new Set(Object.keys(retellArguments).map(name => '/api/retell/' + name.replaceAll('_', '-')));
const query = Client.prototype.query;
Client.prototype.query = function (this: Client, ...args: unknown[]) {
  const sample = active.getStore();
  if (sample) sample.queries++;
  return Reflect.apply(query, this, args);
} as typeof query;

vi.mock('../src/app.js', async importOriginal => {
  const { createApp } = await importOriginal<typeof import('../src/app.js')>();
  return { createApp: (dependencies: AppDependencies) => {
    const calendar = new Proxy(dependencies.calendar, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          const sample = active.getStore(), started = performance.now();
          if (sample) sample.calendarCalls++;
          try { return await Reflect.apply(value, target, args); }
          finally { if (sample) sample.calendarMs += performance.now() - started; }
        };
      },
    });
    const { lock } = dependencies;
    const addLockWait = (started: number) => {
      const sample = active.getStore();
      if (sample) sample.lockMs += performance.now() - started;
    };
    const app = createApp({ ...dependencies, calendar, lock: {
      withLock: (key, fn) => {
        const start = performance.now();
        return lock.withLock(key, guard => { addLockWait(start); return fn(guard); });
      },
      withBusinessLock: (key, fn) => {
        const start = performance.now();
        return lock.withBusinessLock(key, (guard, calendarLock) => {
          addLockWait(start);
          return fn(guard, (id, execute) => {
            const calendarStart = performance.now();
            return calendarLock(id, check => { addLockWait(calendarStart); return execute(check); });
          });
        });
      },
    } }) as ReturnType<typeof createApp> & {
      handle(req: IncomingMessage, res: ServerResponse, next?: (error?: unknown) => void): void;
    };
    const handle = app.handle;
    app.handle = function (req, res, next) {
      const route = req.url?.split('?')[0] ?? '';
      if (!routes.has(route)) return handle.call(this, req, res, next);
      const sample = { route, status: 0, durationMs: 0, queries: 0, lockMs: 0, calendarCalls: 0, calendarMs: 0, responseBytes: 0 };
      const started = performance.now();
      res.once('finish', () => {
        sample.status = res.statusCode;
        sample.durationMs = performance.now() - started;
        sample.responseBytes = Number(res.getHeader('content-length') ?? 0);
        samples.push({ ...sample });
      });
      return active.run(sample, () => handle.call(this, req, res, next));
    };
    return app;
  } };
});

afterAll(() => {
  Client.prototype.query = query;
  const percentile = (values: number[], fraction: number) => {
    const sorted = values.sort((a, b) => a - b);
    return Number(sorted[Math.ceil(fraction * sorted.length) - 1]?.toFixed(2) ?? 0);
  };
  const report = [...routes].sort().map(route => {
    const group = samples.filter(sample => sample.route === route && sample.status === 200);
    const fields = ['queries', 'lockMs', 'calendarCalls', 'calendarMs', 'responseBytes'] as const;
    return { route, count: group.length,
      p50Ms: percentile(group.map(sample => sample.durationMs), 0.50),
      p95Ms: percentile(group.map(sample => sample.durationMs), 0.95),
      ...Object.fromEntries(fields.map(field => [field, percentile(group.map(sample => sample[field]), 0.50)])),
    };
  });
  const version = process.env.MIRA_PROFILE_RETELL === 'after' ? 'after' : 'before';
  mkdirSync('.cache', { recursive: true });
  writeFileSync(`.cache/retell-profile-${version}.json`, JSON.stringify(report, null, 2) + '\n');
});
