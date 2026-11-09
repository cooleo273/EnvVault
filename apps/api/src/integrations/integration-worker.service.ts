import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { createRepositories, summarizeDatabaseError } from '@envvault/database';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { APP_ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { DatabaseService } from '../database/database.service.js';
import { AutomationService } from './automation.service.js';
import { IntegrationApprovalsService } from './integration-approvals.service.js';
import { IntegrationHealthService } from './integration-health.service.js';
import { SyncEngine } from './sync-engine.service.js';
import { SyncSignal } from './sync-signal.service.js';

const PER_PASS = 20;
const HEALTH_PER_PASS = 5;
const RETENTION_BATCH = 500;
const DAY_MS = 86_400_000;
const JOB_RETENTION_DAYS = 180;
const HEALTH_RETENTION_DAYS = 30;
const NOTIFICATION_RETENTION_DAYS = 90;

/**
 * The background loop of the integration engine: recovers abandoned jobs, runs
 * queued ones up to the concurrency limit, evaluates rules, expires approvals
 * and checks connection health. Any number of instances can run it; PostgreSQL
 * decides who gets what.
 */
@Injectable()
export class IntegrationWorkerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('IntegrationWorker');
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
    private readonly engine: SyncEngine,
    private readonly automation: AutomationService,
    private readonly approvals: IntegrationApprovalsService,
    private readonly health: IntegrationHealthService,
    private readonly signal: SyncSignal,
  ) {}

  onApplicationBootstrap(): void {
    const poll = this.env.INTEGRATION_WORKER_POLL_SECONDS;
    if (poll === 0) return;
    this.timer = setInterval(() => void this.tick(), poll * 1000);
    this.timer.unref();
    this.signal.subscribe(() => void this.drain());
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.engine.shutdown();
    await Promise.allSettled(this.running);
  }

  /** Starts claimed jobs without waiting for them, up to the concurrency limit. */
  async drain(workerId: string = this.workerId): Promise<void> {
    if (this.draining || this.stopping) return;
    this.draining = true;
    try {
      while (this.canClaim()) {
        const id = await this.engine.claim(workerId);
        if (!id) return;
        const run: Promise<void> = this.engine
          .run(id, workerId)
          .catch(() => undefined)
          .finally(() => this.running.delete(run));
        this.running.add(run);
      }
    } finally {
      this.draining = false;
    }
  }

  private canClaim(): boolean {
    return !this.stopping && this.running.size < this.env.INTEGRATION_WORKER_CONCURRENCY;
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
      await this.approvals.expire(now, PER_PASS);
      await this.automation.evaluateDue(now, PER_PASS);
      await this.drain();
      await this.health.checkDue(now, HEALTH_PER_PASS);
      await this.purge(now);
    } catch (error) {
      const database = summarizeDatabaseError(error);
      this.logger.warn(
        `Integration worker pass failed (${database?.code ?? database?.type ?? 'unexpected'})`,
      );
    } finally {
      this.passing = false;
    }
  }

  /** Once a day, in bounded batches, so retention never competes with real work. */
  private async purge(now: Date): Promise<void> {
    if (now.getTime() - this.lastPurge < DAY_MS) return;
    this.lastPurge = now.getTime();
    const repos = createRepositories(this.database.client);
    const before = (days: number) => new Date(now.getTime() - days * DAY_MS);
    await repos.syncJobs.purgeFinished(before(JOB_RETENTION_DAYS), RETENTION_BATCH);
    await repos.integrations.purgeHealthChecks(before(HEALTH_RETENTION_DAYS), RETENTION_BATCH);
    await repos.notifications.purgeOlderThan(before(NOTIFICATION_RETENTION_DAYS), RETENTION_BATCH);
  }
}
