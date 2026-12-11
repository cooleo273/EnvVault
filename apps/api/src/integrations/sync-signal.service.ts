import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { APP_ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';

const CHANNEL = 'envvault:integration-jobs';

/**
 * Tells workers on other instances that a job is waiting, so it starts now and
 * not at the next poll. Only ever an optimisation: jobs live in PostgreSQL, and
 * with Redis absent or down a worker finds them on its next poll.
 */
@Injectable()
export class SyncSignal implements OnApplicationShutdown {
  private readonly logger = new Logger(SyncSignal.name);
  private publisher: Redis | null = null;
  private subscriber: Redis | null = null;

  constructor(@Inject(APP_ENV) private readonly env: Env) {}

  private connection(url: string): Redis {
    const redis = new Redis(url, {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2_000,
      retryStrategy: (attempt) => Math.min(attempt * 500, 30_000),
    });
    // Without a listener ioredis reports connection errors as unhandled.
    redis.on('error', () => undefined);
    return redis;
  }

  async notify(): Promise<void> {
    const url = this.env.REDIS_URL;
    if (!url) return;
    try {
      this.publisher ??= this.connection(url);
      await this.publisher.publish(CHANNEL, '1');
    } catch {
      this.logger.debug('Job signal not sent; workers will find the job on their next poll');
    }
  }

  subscribe(onSignal: () => void): void {
    const url = this.env.REDIS_URL;
    if (!url || this.subscriber) return;
    const subscriber = new Redis(url, {
      connectTimeout: 2_000,
      retryStrategy: (attempt) => Math.min(attempt * 500, 30_000),
    });
    subscriber.on('error', () => undefined);
    subscriber.on('message', () => {
      onSignal();
    });
    subscriber.subscribe(CHANNEL).catch(() => undefined);
    this.subscriber = subscriber;
  }

  onApplicationShutdown(): void {
    this.publisher?.disconnect();
    this.subscriber?.disconnect();
  }
}
