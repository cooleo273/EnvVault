import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { createRepositories, summarizeDatabaseError } from '@envvault/database';
import { LIFECYCLE_DEFAULTS } from '@envvault/shared';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { APP_ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { DatabaseService } from '../database/database.service.js';
import { LifecycleMonitor } from './lifecycle-monitor.service.js';
import { RotationEngine } from './rotation-engine.service.js';

const PER_PASS = 20;
const RETENTION_BATCH = 500;
const DAY_MS = 86_400_000;

/**
 * The background loop of the lifecycle: recovers abandoned rotations, closes
 * those whose approval went away, queues what is due, runs queued rotations
 * up to the concurrency limit, and evaluates expiry and detection rules. Any
 * number of instances can run it; PostgreSQL decides who gets what.
 */
@Injectable()
export class LifecycleWorkerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('LifecycleWorker');
  readonly workerId = `${hostname().slice(0, 24)}-${randomUUID().slice(0, 8)}`;
  private timer: NodeJS.Timeout | undefined;
  private passing = false;
  private draining = false;
  private stopping = false;
  private lastPurge = 0;
  private readonly running = new Set<Promise<void>>();

  constructor(
    @Inject(APP_ENV) private readonly env: Env,
    private readonly database: DatabaseService,
    private readonly engine: RotationEngine,
    private readonly monitor: LifecycleMonitor,
  ) {}

  onApplicationBootstrap(): void {
    const poll = this.env.LIFECYCLE_WORKER_POLL_SECONDS;
    if (poll === 0) return;
    this.timer = setInterval(() => void this.tick(), poll * 1000);
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.engine.shutdown();
    await Promise.allSettled(this.running);
  }

  /** Starts claimed rotations without waiting for them, up to the concurrency limit. */
  async drain(now: Date = new Date(), workerId: string = this.workerId): Promise<void> {
    if (this.draining || this.stopping) return;
    this.draining = true;
    try {
      while (this.canClaim()) {
        const id = await this.engine.claim(workerId, undefined, now);
        if (!id) return;
        const run: Promise<void> = this.engine
          .run(id, workerId, () => now)
          .catch(() => undefined)
          .finally(() => this.running.delete(run));
        this.running.add(run);
      }
    } finally {
      this.draining = false;
    }
  }

  private canClaim(): boolean {
    return !this.stopping && this.running.size < this.env.LIFECYCLE_WORKER_CONCURRENCY;
  }

  /** Waits for whatever this worker has started; tests use it to run a pass to the end. */
  async settled(): Promise<void> {
    await Promise.allSettled(this.running);
  }

  async tick(now: Date = new Date()): Promise<void> {
    if (this.passing) return;
    this.passing = true;
    try {
      await this.engine.recoverExpired(now, PER_PASS);
      await this.engine.closeUnapproved(now, PER_PASS);
      await this.monitor.scheduleDue(now, PER_PASS);
      await this.drain(now);
      await this.monitor.warnExpiring(now, PER_PASS);
      await this.monitor.announceExpired(now, PER_PASS);
      await this.monitor.detect(now);
      await this.monitor.encryptionAlerts(now);
      await this.monitor.escalate(now, PER_PASS);
      await this.purge(now);
    } catch (error) {
      const database = summarizeDatabaseError(error);
      this.logger.warn(
        `Lifecycle worker pass failed (${database?.code ?? database?.type ?? 'unexpected'})`,
      );
    } finally {
      this.passing = false;
    }
  }

  /** Once a day, in bounded batches. */
  private async purge(now: Date): Promise<void> {
    if (now.getTime() - this.lastPurge < DAY_MS) return;
    this.lastPurge = now.getTime();
    const repos = createRepositories(this.database.client);
    const before = new Date(now.getTime() - LIFECYCLE_DEFAULTS.historyRetentionDays * DAY_MS);
    await repos.rotations.purgeFinished(before, RETENTION_BATCH);
    await repos.securityAlerts.purgeResolved(before, RETENTION_BATCH);
  }
}
