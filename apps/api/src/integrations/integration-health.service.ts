import { Inject, Injectable } from '@nestjs/common';
import {
  createRepositories,
  type IntegrationConnectionRecord,
  type ProjectScope,
  type Repositories,
} from '@envvault/database';
import {
  type IntegrationConnection,
  type IntegrationHealth,
  type IntegrationHealthStatus,
  providerSupports,
} from '@envvault/shared';
import { ApiException } from '../common/api-exception.js';
import { APP_ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { DatabaseService } from '../database/database.service.js';
import type { ProjectCaller } from '../intelligence/environment-access.service.js';
import {
  configOf,
  healthFromCode,
  IntegrationsService,
  isLastingFailure,
  providerFailure,
} from './integrations.service.js';
import { ProviderError } from './vercel-client.js';

const MAX_BACKOFF_MINUTES = 24 * 60;
const HISTORY = 20;

export type HealthTrigger = 'manual' | 'scheduled' | 'rule';

export interface HealthResult {
  status: IntegrationHealthStatus;
  error: ProviderError | null;
}

/** Waits longer after each failure in a row, so a dead token is not polled every hour. */
export function nextCheckMinutes(baseMinutes: number, failures: number): number {
  return Math.min(baseMinutes * 2 ** Math.min(failures, 10), MAX_BACKOFF_MINUTES);
}

/**
 * Provider connection checks. A check makes the two reads that prove the token
 * and the linked project still work: it reads no variables, triggers no
 * deployment and changes nothing at the provider. Providers without credential
 * checks are never reported healthy or failing.
 */
@Injectable()
export class IntegrationHealthService {
  constructor(
    @Inject(APP_ENV) private readonly env: Env,
    private readonly database: DatabaseService,
    private readonly integrations: IntegrationsService,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  async run(
    scope: ProjectScope,
    connection: IntegrationConnectionRecord,
    trigger: HealthTrigger,
  ): Promise<HealthResult> {
    const now = new Date();
    if (!providerSupports('vercel', 'credentialHealthChecks')) {
      return { status: 'UNKNOWN', error: null };
    }
    const nextCheckAt = (failures: number): Date | null =>
      this.env.INTEGRATION_HEALTH_CHECK_MINUTES === 0
        ? null
        : new Date(
            now.getTime() +
              nextCheckMinutes(this.env.INTEGRATION_HEALTH_CHECK_MINUTES, failures) * 60_000,
          );
    if (connection.disconnectedAt || connection.status === 'DISABLED') {
      await this.repos.integrations.recordHealth(scope, connection.id, {
        status: 'DISABLED',
        errorCode: null,
        latencyMs: null,
        trigger,
        failures: 0,
        nextCheckAt: null,
        now,
      });
      return { status: 'DISABLED', error: null };
    }
    let client;
    try {
      client = await this.integrations.client(scope, connection);
    } catch (error) {
      if (!(error instanceof ApiException)) throw error;
      // The key or credential is unavailable here; that says nothing about the provider.
      await this.repos.integrations.recordHealth(scope, connection.id, {
        status: 'UNKNOWN',
        errorCode: error.code,
        latencyMs: null,
        trigger,
        failures: connection.healthFailures,
        nextCheckAt: nextCheckAt(connection.healthFailures),
        now,
      });
      return { status: 'UNKNOWN', error: null };
    }
    const started = Date.now();
    try {
      await client.account();
      const project = configOf(connection).project;
      if (project) await client.project(project.id);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      const failures = connection.healthFailures + 1;
      const status = healthFromCode(error.code);
      const lasting = isLastingFailure(error.code);
      await this.repos.integrations.recordHealth(scope, connection.id, {
        status,
        errorCode: error.code,
        latencyMs: Date.now() - started,
        trigger,
        failures,
        nextCheckAt: nextCheckAt(failures),
        ...(lasting ? { connectionStatus: 'ERROR' as const } : {}),
        now,
      });
      if (lasting && connection.healthStatus !== status) {
        await this.integrations.notifyLastingFailure(scope, connection.id, error.code, now);
      }
      return { status, error };
    }
    await this.repos.integrations.recordHealth(scope, connection.id, {
      status: 'ACTIVE',
      errorCode: null,
      latencyMs: Date.now() - started,
      trigger,
      failures: 0,
      nextCheckAt: nextCheckAt(0),
      connectionStatus: 'ACTIVE',
      now,
    });
    return { status: 'ACTIVE', error: null };
  }

  async checkNow(caller: ProjectCaller, id: string): Promise<IntegrationConnection> {
    const connection = await this.integrations.connection(caller, id);
    // Refuses a disabled connection, as a person asked for a check that cannot run.
    await this.integrations.client(caller.project.scope, connection);
    const result = await this.run(caller.project.scope, connection, 'manual');
    if (result.error) throw providerFailure(result.error);
    return this.integrations.get(caller, id);
  }

  async health(caller: ProjectCaller, id: string): Promise<IntegrationHealth> {
    const connection = await this.integrations.connection(caller, id);
    const history = await this.repos.integrations.healthHistory(id, HISTORY);
    return {
      integrationId: id,
      status: this.integrations.present(connection).health,
      consecutiveFailures: connection.healthFailures,
      lastCheckedAt: connection.lastCheckedAt?.toISOString() ?? null,
      nextCheckAt: connection.nextHealthCheckAt?.toISOString() ?? null,
      history: history.map((h) => ({
        id: h.id,
        status: h.status,
        errorCode: h.errorCode,
        latencyMs: h.latencyMs,
        trigger: h.trigger as HealthTrigger,
        checkedAt: h.checkedAt.toISOString(),
      })),
    };
  }

  /** Scheduled checks, bounded per pass. Each is deferred first so only one instance runs it. */
  async checkDue(now: Date, limit: number): Promise<number> {
    if (this.env.INTEGRATION_HEALTH_CHECK_MINUTES === 0) return 0;
    const due = await this.repos.integrations.dueForHealthCheck(now, limit);
    let checked = 0;
    for (const row of due) {
      const scope = await this.integrations.scopeOf(row.id);
      if (!scope) continue;
      const connection = await this.repos.integrations.getConnection(scope, row.id);
      if (!connection) continue;
      const deferred = await this.repos.integrations.deferHealthCheck(
        row.id,
        connection.nextHealthCheckAt,
        new Date(now.getTime() + this.env.INTEGRATION_HEALTH_CHECK_MINUTES * 60_000),
      );
      if (!deferred) continue;
      await this.run(scope, connection, 'scheduled');
      checked += 1;
    }
    return checked;
  }
}
