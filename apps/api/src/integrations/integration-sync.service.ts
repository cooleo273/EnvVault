import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import {
  createRepositories,
  getConstraintViolation,
  type MappingRecord,
  type Repositories,
  type SyncJobDetail,
  withTransaction,
} from '@envvault/database';
import {
  AUTOMATION_ERROR_CODES,
  AUTOMATION_LIMITS,
  type createSyncJobInputSchema,
  type DriftReport,
  INTEGRATION_ERROR_CODES,
  isTerminalSyncStatus,
  NOTIFICATION_TYPES,
  type Paginated,
  type SyncAttempt,
  type SyncJob,
  type SyncJobList,
  type SyncPlan,
  type syncInputSchema,
  type syncJobQuerySchema,
} from '@envvault/shared';
import type { z } from 'zod';
import type { AuthorizedEnvironment } from '../auth/principal.js';
import { ApiException } from '../common/api-exception.js';
import { uuidV7 } from '../common/uuid-v7.js';
import { DatabaseService } from '../database/database.service.js';
import {
  EnvironmentAccessService,
  type ProjectCaller,
} from '../intelligence/environment-access.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SensitiveRateLimiter } from '../rate-limit/sensitive-rate-limiter.js';
import { driftReport, missingTargetReport } from './drift.js';
import { IntegrationsService } from './integrations.service.js';
import { approvalSummary, gateFor } from './sync-approval.js';
import { SyncEngine } from './sync-engine.service.js';
import { isProductionTarget, targetLabel } from './sync-gates.js';
import { snapshotOf } from './sync-plan.js';
import { SyncPlanner } from './sync-planner.service.js';
import { SyncSignal } from './sync-signal.service.js';
import type { ItemResult } from './sync-result.js';
import { ProviderError } from './vercel-client.js';

type SyncInput = z.output<typeof syncInputSchema>;
type JobInput = z.output<typeof createSyncJobInputSchema>;
type JobQuery = z.output<typeof syncJobQuerySchema>;

const fail = (status: HttpStatus, code: string, message: string) =>
  new ApiException(status, code, message);
const notFound = () => fail(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Not found');
const iso = (d: Date | null) => d?.toISOString() ?? null;

/**
 * The request side of synchronisation: previews, creating jobs, and reading,
 * retrying and cancelling them. Values never pass through here; that is the
 * engine's work, done under a lease. A job is created only for a plan someone
 * confirmed, and it holds what was confirmed, never what it would write.
 */
@Injectable()
export class IntegrationSyncService {
  private readonly logger = new Logger(IntegrationSyncService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly integrations: IntegrationsService,
    private readonly access: EnvironmentAccessService,
    private readonly limiter: SensitiveRateLimiter,
    private readonly planner: SyncPlanner,
    private readonly engine: SyncEngine,
    private readonly signal: SyncSignal,
    private readonly notifications: NotificationsService,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  private async mapping(caller: ProjectCaller, connectionId: string, mappingId: string) {
    const connection = await this.integrations.connection(caller, connectionId);
    const mapping = await this.repos.integrations.getMapping(
      caller.project.scope,
      connectionId,
      mappingId,
    );
    if (!mapping || mapping.environment.deletedAt) throw notFound();
    return { connection, mapping };
  }

  private async environment(
    caller: ProjectCaller,
    mapping: MappingRecord,
    permissions: string[],
    attempted: string,
  ): Promise<AuthorizedEnvironment> {
    const environment = await this.access.environment(caller, mapping.environment.id);
    if (!environment) throw notFound();
    const missing = permissions.filter((p) => !environment.permissions.has(p));
    if (missing.length > 0) {
      await this.repos.audit.append({
        workspaceId: caller.project.scope.workspaceId,
        projectId: caller.project.scope.projectId,
        environmentId: mapping.environment.id,
        actorUserId: caller.principal.userId,
        action: 'integration.sync_refused',
        outcome: 'DENIED',
        resourceType: 'integration',
        resourceId: mapping.integrationConnectionId,
        requestId: caller.requestId,
        metadata: { mappingId: mapping.id, attempted, missing },
      });
      throw fail(
        HttpStatus.FORBIDDEN,
        'FORBIDDEN',
        environment.isProtected
          ? `This environment is protected. ${missing.join(' and ')} must be granted to you on it directly.`
          : `You need ${missing.join(' and ')} on this environment`,
      );
    }
    return environment;
  }

  private confirmation(mapping: MappingRecord, environment: AuthorizedEnvironment) {
    return {
      protectedEnvironment: environment.isProtected,
      production: isProductionTarget(mapping),
    };
  }

  private async planFor(
    caller: ProjectCaller,
    connectionId: string,
    mapping: MappingRecord,
    environment: AuthorizedEnvironment,
  ) {
    const connection = await this.integrations.connection(caller, connectionId);
    const client = await this.integrations.client(caller.project.scope, connection);
    try {
      return await this.planner.plan(environment.scope, connection, mapping, client);
    } catch (error) {
      return this.integrations.providerError(caller, connectionId, error);
    }
  }

  async preview(caller: ProjectCaller, connectionId: string, mappingId: string): Promise<SyncPlan> {
    const { mapping } = await this.mapping(caller, connectionId, mappingId);
    const environment = await this.environment(
      caller,
      mapping,
      ['secret:list'],
      'integration.previewed',
    );
    const { plan } = await this.planFor(caller, connectionId, mapping, environment);
    const counts = { create: 0, update: 0, unchanged: 0, conflict: 0, remove: 0 };
    for (const item of plan.items) counts[item.action] += 1;
    return {
      mappingId,
      planHash: plan.hash,
      items: plan.items.map(({ key, action, conflict, needsOverwrite, needsRemoval }) => ({
        key,
        action,
        conflict,
        needsOverwrite,
        needsRemoval,
      })),
      counts,
      unrelated: plan.unrelated,
      requiresConfirmation: this.confirmation(mapping, environment),
    };
  }

  /** A dry run: what differs and what a run would do. Nothing at the provider changes. */
  async reconcilePreview(
    caller: ProjectCaller,
    connectionId: string,
    mappingId: string,
  ): Promise<DriftReport> {
    const { connection, mapping } = await this.mapping(caller, connectionId, mappingId);
    const environment = await this.environment(
      caller,
      mapping,
      ['secret:list'],
      'integration.reconcile_previewed',
    );
    const client = await this.integrations.client(caller.project.scope, connection);
    return this.driftOf(caller, connectionId, mapping, environment, client);
  }

  /** Shared with scheduled reconciliation. A provider failure here is the caller's to report. */
  async driftOf(
    caller: ProjectCaller,
    connectionId: string,
    mapping: MappingRecord,
    environment: AuthorizedEnvironment,
    client: Awaited<ReturnType<IntegrationsService['client']>>,
  ): Promise<DriftReport> {
    const now = new Date();
    const repos = this.repos;
    const connection = await this.integrations.connection(caller, connectionId);
    let report: DriftReport;
    try {
      const project = this.integrations.linkedProject(connection);
      await client.project(project.id);
      const custom =
        mapping.target === 'CUSTOM'
          ? (await client.customEnvironments(project.id)).some(
              (e) => e.id === mapping.customEnvironmentId,
            )
          : true;
      if (!custom) {
        report = missingTargetReport(mapping.id, now);
      } else {
        const { plan } = await this.planner.plan(environment.scope, connection, mapping, client);
        const managed = await repos.integrations.managedVariables(mapping.id);
        const stats = await repos.syncJobs.connectionStats(caller.project.scope, connectionId);
        report = driftReport({
          mappingId: mapping.id,
          plan,
          managed,
          lastSuccessfulSyncAt: mapping.lastSyncedAt ?? stats.lastSuccessfulSyncAt,
          now,
        });
      }
    } catch (error) {
      if (
        error instanceof ProviderError &&
        error.code === INTEGRATION_ERROR_CODES.PROVIDER_NOT_FOUND
      ) {
        report = missingTargetReport(mapping.id, now);
      } else {
        return this.integrations.providerError(caller, connectionId, error);
      }
    }
    await repos.integrations.recordDrift(
      mapping.id,
      { status: report.status, ...report.counts },
      now,
    );
    return report;
  }

  /** Validates a confirmed plan and stores the job. Nothing has run when this returns. */
  private async enqueue(
    caller: ProjectCaller,
    connectionId: string,
    mappingId: string,
    input: SyncInput & { reason?: string | undefined; reconcile?: boolean },
    idempotencyKey: string | null,
  ): Promise<SyncJobDetail> {
    const { mapping } = await this.mapping(caller, connectionId, mappingId);
    // Copying values out of EnvVault is an export: the same permissions apply.
    const environment = await this.environment(
      caller,
      mapping,
      ['secret:read', 'secret:export'],
      'integration.synced',
    );
    const needs = this.confirmation(mapping, environment);
    if (
      (needs.protectedEnvironment && !input.confirmProtected) ||
      (needs.production && !input.confirmProduction)
    ) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        INTEGRATION_ERROR_CODES.SYNC_CONFIRMATION_REQUIRED,
        'Confirm copying a protected environment or to Vercel Production before synchronising',
      );
    }
    await this.limiter.consume({ userId: caller.principal.userId, action: 'integration-sync' });
    const now = new Date();
    const id = uuidV7();
    const scope = caller.project.scope;
    // A run that was refused stays in the history, with why.
    const refused = {
      id,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      integrationConnectionId: connectionId,
      environmentId: mapping.environment.id,
      mappingId,
      trigger: input.reconcile ? ('RECONCILIATION' as const) : ('MANUAL' as const),
      requestedById: caller.principal.userId,
      planHash: input.planHash,
      idempotencyKey: `manual:${id}`,
      now,
    };
    const planned = await this.planFor(caller, connectionId, mapping, environment).catch(
      async (error: unknown) => {
        await this.repos.syncJobs.recordRefused({
          ...refused,
          status: 'FAILED',
          errorCode: error instanceof ApiException ? error.code : 'FAILED',
          errorMessage: 'The plan could not be computed',
        });
        throw error;
      },
    );
    if (planned.plan.hash !== input.planHash) {
      await this.repos.syncJobs.recordRefused({
        ...refused,
        status: 'CANCELLED',
        errorCode: INTEGRATION_ERROR_CODES.SYNC_PLAN_CHANGED,
        errorMessage: 'The plan changed after the preview',
      });
      throw fail(
        HttpStatus.CONFLICT,
        INTEGRATION_ERROR_CODES.SYNC_PLAN_CHANGED,
        'Something changed in EnvVault or Vercel since the preview. Preview again and confirm the new plan.',
      );
    }
    const required = await gateFor(this.repos, { ruleId: null }, mapping, environment, now);
    try {
      await withTransaction(this.database.client, async (tx) => {
        const repos = createRepositories(tx);
        await repos.syncJobs.create({
          id,
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          integrationConnectionId: connectionId,
          environmentId: mapping.environment.id,
          mappingId,
          status: required > 0 ? 'AWAITING_APPROVAL' : 'QUEUED',
          trigger: input.reconcile ? 'RECONCILIATION' : 'MANUAL',
          requestedById: caller.principal.userId,
          planHash: planned.plan.hash,
          planSnapshot: snapshotOf(planned.plan.items),
          idempotencyKey: `manual:${idempotencyKey ?? id}`,
          reason: input.reason ?? null,
          overwrite: input.overwrite,
          removeManaged: input.removeManaged,
        });
        if (required > 0) {
          await repos.integrationApprovals.create({
            id: uuidV7(),
            workspaceId: scope.workspaceId,
            projectId: scope.projectId,
            integrationConnectionId: connectionId,
            environmentId: mapping.environment.id,
            mappingId,
            kind: 'SYNC_RUN',
            syncJobId: id,
            subjectHash: planned.plan.hash,
            target: targetLabel(mapping),
            summary: approvalSummary(planned.plan.items),
            requiredApprovals: required,
            requestedById: caller.principal.userId,
            expiresAt: new Date(now.getTime() + AUTOMATION_LIMITS.approvalTtlHours * 3_600_000),
          });
        }
        await repos.audit.append({
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          environmentId: mapping.environment.id,
          actorUserId: caller.principal.userId,
          action: required > 0 ? 'integration.approval_requested' : 'integration.sync_queued',
          outcome: 'SUCCESS',
          resourceType: 'integration',
          resourceId: connectionId,
          requestId: caller.requestId,
          metadata: { jobId: id, mappingId, target: mapping.target, required },
        });
      });
    } catch (error) {
      if (getConstraintViolation(error)?.constraint === 'integration_sync_jobs_active_key') {
        throw fail(
          HttpStatus.CONFLICT,
          INTEGRATION_ERROR_CODES.SYNC_IN_PROGRESS,
          'A synchronisation of this mapping is already running',
        );
      }
      throw error;
    }
    if (required > 0) {
      await this.notifications.notify({
        scope,
        type: NOTIFICATION_TYPES.approvalRequired,
        title: 'A synchronisation needs your approval',
        body: `${mapping.environment.name} to ${targetLabel(mapping)} is waiting for a reviewer.`,
        path: 'integrations/approvals',
        dedupe: `${NOTIFICATION_TYPES.approvalRequired}:${id}`,
        audience: { permission: 'change_request:review', environmentId: mapping.environment.id },
      });
    }
    const job = await this.repos.syncJobs.get(scope, id);
    if (!job) throw notFound();
    return job;
  }

  /** The 5B route: answers with the finished job when it could run straight away. */
  async sync(
    caller: ProjectCaller,
    connectionId: string,
    mappingId: string,
    input: SyncInput,
    idempotencyKey: string | null,
  ): Promise<SyncJob> {
    const job = await this.enqueue(caller, connectionId, mappingId, input, idempotencyKey);
    if (job.status === 'QUEUED') {
      const workerId = `request-${job.id}`.slice(0, 64);
      if (await this.engine.claim(workerId, job.id)) await this.engine.run(job.id, workerId);
      else await this.signal.notify();
    }
    return this.job(caller, job.id);
  }

  /** Answers as soon as the job is stored; a worker takes it from there. */
  async createJob(
    caller: ProjectCaller,
    connectionId: string,
    mappingId: string,
    input: JobInput,
    idempotencyKey: string | null,
  ): Promise<SyncJob> {
    const job = await this.enqueue(caller, connectionId, mappingId, input, idempotencyKey);
    await this.signal.notify();
    return this.present(job);
  }

  async retry(caller: ProjectCaller, jobId: string): Promise<SyncJob> {
    const scope = caller.project.scope;
    const job = await this.repos.syncJobs.get(scope, jobId);
    if (!job) throw notFound();
    const { mappingId } = job;
    if (!isTerminalSyncStatus(job.status) || job.status === 'SUCCEEDED' || !mappingId) {
      throw fail(
        HttpStatus.CONFLICT,
        AUTOMATION_ERROR_CODES.JOB_NOT_RETRYABLE,
        'Only a failed, partial, cancelled or dead lettered job can be retried',
      );
    }
    const { mapping } = await this.mapping(caller, job.integrationConnectionId, mappingId);
    await this.environment(
      caller,
      mapping,
      ['secret:read', 'secret:export'],
      'integration.retried',
    );
    await this.limiter.consume({ userId: caller.principal.userId, action: 'integration-sync' });
    const id = uuidV7();
    try {
      await withTransaction(this.database.client, async (tx) => {
        const repos = createRepositories(tx);
        await repos.syncJobs.create({
          id,
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          integrationConnectionId: job.integrationConnectionId,
          environmentId: job.environmentId,
          mappingId,
          status: 'QUEUED',
          trigger: 'MANUAL',
          requestedById: caller.principal.userId,
          ruleId: null,
          retryOfJobId: job.id,
          planSnapshot: job.planSnapshot as unknown[],
          // One retry per job: a double click, or two people, get the same answer.
          idempotencyKey: `retry:${job.id}`,
          reason: `Retry of ${job.id}`,
          overwrite: job.overwrite,
          removeManaged: job.removeManaged,
        });
        await repos.audit.append({
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          environmentId: job.environmentId,
          actorUserId: caller.principal.userId,
          action: 'integration.sync_retried',
          outcome: 'SUCCESS',
          resourceType: 'integration',
          resourceId: job.integrationConnectionId,
          requestId: caller.requestId,
          metadata: { jobId: id, retryOf: job.id },
        });
      });
    } catch (error) {
      const constraint = getConstraintViolation(error)?.constraint;
      if (constraint === 'integration_sync_jobs_active_key') {
        throw fail(
          HttpStatus.CONFLICT,
          INTEGRATION_ERROR_CODES.SYNC_IN_PROGRESS,
          'A synchronisation of this mapping is already running',
        );
      }
      if (getConstraintViolation(error)?.kind === 'unique') {
        throw fail(
          HttpStatus.CONFLICT,
          AUTOMATION_ERROR_CODES.JOB_NOT_RETRYABLE,
          'This job was already retried',
        );
      }
      throw error;
    }
    await this.signal.notify();
    return this.job(caller, id);
  }

  async cancel(caller: ProjectCaller, jobId: string): Promise<SyncJob> {
    const scope = caller.project.scope;
    const job = await this.repos.syncJobs.get(scope, jobId);
    if (!job) throw notFound();
    const now = new Date();
    const result = await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      const outcome = await repos.syncJobs.cancel(job.id, {
        now,
        errorCode: null,
        errorMessage: 'Cancelled',
      });
      if (outcome === 'finished') return outcome;
      if (outcome === 'cancelled') {
        const approval = await repos.integrationApprovals.forJob(job.id);
        if (approval) await repos.integrationApprovals.settle(approval.id, 'CANCELLED', now);
      }
      await repos.audit.append({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        environmentId: job.environmentId,
        actorUserId: caller.principal.userId,
        action: 'integration.sync_cancelled',
        outcome: 'SUCCESS',
        resourceType: 'integration',
        resourceId: job.integrationConnectionId,
        requestId: caller.requestId,
        metadata: { jobId: job.id, result: outcome },
      });
      return outcome;
    });
    if (result === 'finished') {
      throw fail(
        HttpStatus.CONFLICT,
        AUTOMATION_ERROR_CODES.JOB_NOT_CANCELLABLE,
        'This job has already finished',
      );
    }
    return this.job(caller, job.id);
  }

  present(job: SyncJobDetail): SyncJob {
    const summary = (job.summary ?? {}) as {
      counts?: Record<string, number>;
      items?: ItemResult[];
      retryAfterSeconds?: number | null;
      redeployRequired?: boolean;
    };
    return {
      id: job.id,
      integrationId: job.integrationConnectionId,
      mappingId: job.mappingId,
      environmentId: job.environmentId,
      status: job.status,
      trigger: job.trigger,
      reason: job.reason,
      rule: job.rule,
      retryOfJobId: job.retryOfJobId,
      attempt: job.attempt,
      maxAttempts: job.maxAttempts,
      scheduledAt: job.scheduledAt.toISOString(),
      cancelRequested: job.cancelRequestedAt !== null,
      createdAt: job.createdAt.toISOString(),
      startedAt: iso(job.startedAt),
      finishedAt: iso(job.finishedAt),
      errorCode: job.errorCode,
      errorMessage: job.errorMessage,
      retryAfterSeconds: summary.retryAfterSeconds ?? null,
      counts: summary.counts ?? {},
      items: summary.items ?? [],
      requestedBy: job.requestedBy,
      redeployRequired: summary.redeployRequired === true,
    };
  }

  async job(caller: ProjectCaller, jobId: string): Promise<SyncJob> {
    const job = await this.repos.syncJobs.get(caller.project.scope, jobId);
    if (!job) throw notFound();
    return this.present(job);
  }

  async jobs(caller: ProjectCaller, connectionId: string): Promise<SyncJobList> {
    await this.integrations.connection(caller, connectionId);
    const { items } = await this.repos.syncJobs.list(
      caller.project.scope,
      { integrationConnectionId: connectionId },
      { skip: 0, take: 50 },
    );
    return { items: items.map((r) => this.present(r)) };
  }

  async listJobs(caller: ProjectCaller, query: JobQuery): Promise<Paginated<SyncJob>> {
    const { items, total } = await this.repos.syncJobs.list(
      caller.project.scope,
      {
        status: query.status,
        integrationConnectionId: query.integrationId,
        environmentId: query.environmentId,
        // Only Vercel runs jobs; other providers have nothing to list.
        provider: query.provider === 'vercel' ? 'VERCEL' : undefined,
        from: query.from ? new Date(query.from) : undefined,
        to: query.to ? new Date(query.to) : undefined,
        search: query.search,
      },
      { skip: (query.page - 1) * query.pageSize, take: query.pageSize },
    );
    const empty = query.provider !== undefined && query.provider !== 'vercel';
    return {
      items: empty ? [] : items.map((r) => this.present(r)),
      page: query.page,
      pageSize: query.pageSize,
      total: empty ? 0 : total,
    };
  }

  async attempts(
    caller: ProjectCaller,
    jobId: string,
    page: { page: number; pageSize: number },
  ): Promise<Paginated<SyncAttempt>> {
    const job = await this.repos.syncJobs.get(caller.project.scope, jobId);
    if (!job) throw notFound();
    const { items, total } = await this.repos.syncJobs.attempts(jobId, {
      skip: (page.page - 1) * page.pageSize,
      take: page.pageSize,
    });
    return {
      items: items.map((a) => ({
        id: a.id,
        number: a.number,
        status: a.status,
        startedAt: a.startedAt.toISOString(),
        finishedAt: iso(a.finishedAt),
        errorCode: a.errorCode,
        errorMessage: a.errorMessage,
        counts: (a.counts ?? {}) as Record<string, number>,
        uncertainKey: a.inFlightKey,
      })),
      page: page.page,
      pageSize: page.pageSize,
      total,
    };
  }
}
