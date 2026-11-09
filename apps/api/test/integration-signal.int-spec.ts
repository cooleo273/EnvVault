import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/config/env.js';
import { SyncSignal } from '../src/integrations/sync-signal.service.js';

const url = process.env.INTEGRATION_TEST_REDIS_URL;

describe.skipIf(!url)('real Redis job signals', () => {
  const signals: SyncSignal[] = [];
  const clients: Redis[] = [];
  afterAll(() => {
    for (const signal of signals) signal.onApplicationShutdown();
    for (const client of clients) client.disconnect();
  });

  it('wakes another instance and publishes only a constant marker', async () => {
    const publisher = new SyncSignal({ REDIS_URL: url } as Env);
    const subscriber = new SyncSignal({ REDIS_URL: url } as Env);
    signals.push(publisher, subscriber);
    let received = 0;
    subscriber.subscribe(() => received++);
    const observer = new Redis(url!);
    clients.push(observer);
    const payloads: string[] = [];
    observer.on('message', (_channel, payload: string) => payloads.push(payload));
    await observer.subscribe('envvault:integration-jobs');
    await expect
      .poll(async () => {
        await publisher.notify();
        return received;
      })
      .toBeGreaterThan(0);
    expect(payloads.length).toBeGreaterThan(0);
    expect(payloads.every((payload) => payload === '1')).toBe(true);
  });

  it('returns when Redis is unavailable so polling can continue', async () => {
    const unavailable = new SyncSignal({ REDIS_URL: 'redis://127.0.0.1:1' } as Env);
    signals.push(unavailable);
    await expect(unavailable.notify()).resolves.toBeUndefined();
  });
});
