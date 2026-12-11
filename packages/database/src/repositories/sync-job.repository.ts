import type { DbClient } from '../client.js';
import type {
  Prisma,
  SyncAttemptStatus,
  SyncJobStatus,
  SyncTrigger,
} from '../generated/prisma/client.js';
import type { ProjectScope } from '../scope.js';

const userRef = { select: { id: true, email: true, displayName: true } } as const;

const jobSelect = {
  id: true,
  workspaceId: true,
  projectId: true,
  integrationConnectionId: true,
  mappingId: true,
  environmentId: true,
  status: true,
  trigger: true,
  reason: true,
  attempt: true,
  maxAttempts: true,
  scheduledAt: true,
  startedAt: true,
  finishedAt: true,
  errorCode: true,
  errorMessage: true,
  summary: true,
  planHash: true,
  planSnapshot: true,
  overwrite: true,
  removeManaged: true,
  retryOfJobId: true,
  ruleId: true,
  leaseOwner: true,
  cancelRequestedAt: true,
  idempotencyKey: true,
  createdAt: true,
  requestedById: true,
  requestedBy: userRef,
  rule: { select: { id: true, name: true } },
} as const;

export type SyncJobDetail = Prisma.IntegrationSyncJobGetPayload<{ select: typeof jobSelect }>;

export interface NewSyncJob {
  id: string;
  workspaceId: string;
  projectId: string;
  integrationConnectionId: string;
  environmentId: string;
  mappingId: string;
  status: 'QUEUED' | 'AWAITING_APPROVAL';
  trigger: SyncTrigger;
  requestedById: string | null;
  ruleId?: string | null;
  retryOfJobId?: string | null;
  planHash?: string | null;
  planSnapshot?: unknown[];
  idempotencyKey: string;
  reason?: string | null;
  overwrite?: boolean;
  removeManaged?: boolean;
}

export interface SyncJobFilter {
  status?: SyncJobStatus | undefined;
  integrationConnectionId?: string | undefined;
  environmentId?: string | undefined;
  provider?: 'VERCEL' | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  search?: string | undefined;
}

export interface JobOutcome {
  status: SyncJobStatus;
  attemptStatus: SyncAttemptStatus;
  summary: Record<string, unknown>;
  counts: Record<string, number>;
  errorCode: string | null;
  errorMessage: string | null;
  now: Date;
  /** Next attempt, for RETRY_SCHEDULED. */
  scheduledAt?: Date;
  /** Keeps a write left in doubt on the attempt's record. */
  keepInFlightKey?: boolean;
}

const ACTIVE: SyncJobStatus[] = ['AWAITING_APPROVAL', 'QUEUED', 'RUNNING', 'RETRY_SCHEDULED'];
const FINISHED_WITH_RESULT: SyncJobStatus[] = ['SUCCEEDED', 'PARTIAL', 'FAILED', 'DEAD_LETTERED'];

/**
 * The durable job queue. PostgreSQL is the source of truth: a job is claimed
 * with SKIP LOCKED under a lease, and every later write from the worker names
 * that lease, so a worker that lost its job can no longer change it.
 */
export class SyncJobRepository {
  constructor(private readonly db: DbClient) {}

  /** Throws a unique violation while the mapping has an active job. */
  async create(job: NewSyncJob): Promise<void> {
    await this.db.integrationSyncJob.create({ data: this.row(job) });
  }

  /** For automation: a slot that already ran, or a busy mapping, is not an error. */
  async createIfAbsent(job: NewSyncJob): Promise<boolean> {
    const result = await this.db.integrationSyncJob.createMany({
      data: [this.row(job)],
      skipDuplicates: true,
    });
    return result.count === 1;
  }

  /** Keeps a refused request in the history. It never ran, so it needs no lease or attempt. */
  async recordRefused(
    job: Omit<NewSyncJob, 'status'> & {
      status: 'FAILED' | 'CANCELLED';
      errorCode: string;
      errorMessage: string;
      now: Date;
    },
  ): Promise<void> {
    const { status, errorCode, errorMessage, now, ...rest } = job;
    await this.db.integrationSyncJob.create({
      data: {
        ...this.row({ ...rest, status: 'QUEUED' }),
        status,
        errorCode,
        errorMessage,
        startedAt: now,
        finishedAt: now,
      },
    });
  }

  private row(job: NewSyncJob): Prisma.IntegrationSyncJobUncheckedCreateInput {
    return {
      id: job.id,
      workspaceId: job.workspaceId,
      projectId: job.projectId,
      integrationConnectionId: job.integrationConnectionId,
      environmentId: job.environmentId,
      mappingId: job.mappingId,
      status: job.status,
      trigger: job.trigger,
      requestedById: job.requestedById,
      ruleId: job.ruleId ?? null,
      retryOfJobId: job.retryOfJobId ?? null,
      planHash: job.planHash ?? null,
      planSnapshot: (job.planSnapshot ?? []) as Prisma.InputJsonValue,
      idempotencyKey: job.idempotencyKey,
      reason: job.reason ?? null,
      overwrite: job.overwrite ?? false,
      removeManaged: job.removeManaged ?? false,
    };
  }

  /**
   * Takes the next eligible job, or the named one. One statement, so the job
   * and its attempt row appear together. A concurrent claim for the same
   * connection loses on `integration_sync_jobs_running_key`; callers treat that
   * as nothing to do.
   */
  async claim(input: {
    workerId: string;
    now: Date;
    leaseSeconds: number;
    jobId?: string;
  }): Promise<string | null> {
    const expires = new Date(input.now.getTime() + input.leaseSeconds * 1000);
    const only = input.jobId ?? null;
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      WITH next AS (
        SELECT j."id" FROM "integration_sync_jobs" j
        WHERE j."status"::text IN ('QUEUED', 'RETRY_SCHEDULED')
          AND j."scheduled_at" <= ${input.now}
          AND (${only}::uuid IS NULL OR j."id" = ${only}::uuid)
          AND NOT EXISTS (
            SELECT 1 FROM "integration_sync_jobs" r
            WHERE r."integration_connection_id" = j."integration_connection_id"
              AND r."status"::text = 'RUNNING'
          )
        ORDER BY j."scheduled_at", j."id"
        FOR UPDATE OF j SKIP LOCKED
        LIMIT 1
      ), claimed AS (
        UPDATE "integration_sync_jobs" j
        SET "status" = 'RUNNING',
            "attempt" = j."attempt" + 1,
            "lease_owner" = ${input.workerId},
            "lease_expires_at" = ${expires},
            "heartbeat_at" = ${input.now},
            "started_at" = COALESCE(j."started_at", ${input.now}),
            "updated_at" = ${input.now}
        FROM next WHERE j."id" = next."id"
        RETURNING j."id", j."workspace_id", j."attempt"
      ), attempt AS (
        INSERT INTO "integration_sync_attempts"
          ("id", "workspace_id", "sync_job_id", "number", "worker_id", "started_at")
        SELECT gen_random_uuid(), c."workspace_id", c."id", c."attempt", ${input.workerId}, ${input.now}
        FROM claimed c
      )
      SELECT "id" FROM claimed`;
    return rows[0]?.id ?? null;
  }

  async byId(id: string): Promise<SyncJobDetail | null> {
    return this.db.integrationSyncJob.findUnique({ where: { id }, select: jobSelect });
  }

  async get(scope: ProjectScope, id: string): Promise<SyncJobDetail | null> {
    return this.db.integrationSyncJob.findFirst({
      where: { id, workspaceId: scope.workspaceId, projectId: scope.projectId },
      select: jobSelect,
    });
  }

  /** Renews the lease. Null means the job is no longer this worker's. */
  async heartbeat(
    id: string,
    workerId: string,
    now: Date,
    leaseSeconds: number,
  ): Promise<{ cancelRequested: boolean } | null> {
    const held = await this.db.integrationSyncJob.updateMany({
      where: { id, leaseOwner: workerId, status: 'RUNNING' },
      data: {
        leaseExpiresAt: new Date(now.getTime() + leaseSeconds * 1000),
        heartbeatAt: now,
      },
    });
    if (held.count !== 1) return null;
    const row = await this.db.integrationSyncJob.findUnique({
      where: { id },
      select: { cancelRequestedAt: true },
    });
    return { cancelRequested: Boolean(row?.cancelRequestedAt) };
  }

  /** Written before a provider write, so a crash leaves a record of the key in doubt. */
  async setInFlight(jobId: string, attempt: number, key: string | null): Promise<void> {
    await this.db.integrationSyncAttempt.update({
      where: { syncJobId_number: { syncJobId: jobId, number: attempt } },
      data: { inFlightKey: key },
    });
  }

  async savePlan(
    id: string,
    workerId: string,
    planHash: string,
    snapshot: unknown[],
  ): Promise<boolean> {
    const result = await this.db.integrationSyncJob.updateMany({
      where: { id, leaseOwner: workerId },
      data: { planHash, planSnapshot: snapshot as Prisma.InputJsonValue },
    });
    return result.count === 1;
  }

  /** Ends an attempt, conditional on still holding the lease. */
  async finish(
    id: string,
    workerId: string,
    attempt: number,
    outcome: JobOutcome,
  ): Promise<boolean> {
    const parked = outcome.status === 'RETRY_SCHEDULED' || outcome.status === 'AWAITING_APPROVAL';
    const result = await this.db.integrationSyncJob.updateMany({
      where: { id, leaseOwner: workerId, status: 'RUNNING' },
      data: {
        status: outcome.status,
        summary: outcome.summary as Prisma.InputJsonValue,
        errorCode: outcome.errorCode,
        errorMessage: outcome.errorMessage,
        leaseOwner: null,
        leaseExpiresAt: null,
        ...(parked ? {} : { finishedAt: outcome.now }),
        ...(outcome.scheduledAt ? { scheduledAt: outcome.scheduledAt } : {}),
      },
    });
    if (result.count !== 1) return false;
    await this.db.integrationSyncAttempt.update({
      where: { syncJobId_number: { syncJobId: id, number: attempt } },
      data: {
        status: outcome.attemptStatus,
        errorCode: outcome.errorCode,
        errorMessage: outcome.errorMessage,
        counts: outcome.counts,
        finishedAt: outcome.now,
        ...(outcome.keepInFlightKey ? {} : { inFlightKey: null }),
      },
    });
    return true;
  }

  /** Jobs whose worker stopped renewing its lease. */
  async expired(now: Date, limit: number) {
    return this.db.integrationSyncJob.findMany({
      where: { status: 'RUNNING', leaseExpiresAt: { lt: now } },
      select: { id: true, leaseOwner: true, attempt: true },
      orderBy: { leaseExpiresAt: 'asc' },
      take: limit,
    });
  }

  async attemptInFlightKey(jobId: string, attempt: number): Promise<string | null> {
    const row = await this.db.integrationSyncAttempt.findUnique({
      where: { syncJobId_number: { syncJobId: jobId, number: attempt } },
      select: { inFlightKey: true },
    });
    return row?.inFlightKey ?? null;
  }

  /** Keys left in doubt by earlier attempts of a job. */
  async uncertainKeys(jobId: string): Promise<string[]> {
    const rows = await this.db.integrationSyncAttempt.findMany({
      where: { syncJobId: jobId, status: 'LOST', inFlightKey: { not: null } },
      select: { inFlightKey: true },
    });
    return rows.flatMap((r) => (r.inFlightKey ? [r.inFlightKey] : []));
  }

  async approvalReleased(id: string, now: Date): Promise<boolean> {
    const result = await this.db.integrationSyncJob.updateMany({
      where: { id, status: 'AWAITING_APPROVAL' },
      data: { status: 'QUEUED', scheduledAt: now },
    });
    return result.count === 1;
  }

  /** Cancels a job no worker holds. A running job is asked to stop at its next check. */
  async cancel(
    id: string,
    input: { now: Date; errorCode: string | null; errorMessage: string },
  ): Promise<'cancelled' | 'requested' | 'finished'> {
    // A job that never ran has no start time, and a finished job must have one.
    const stopped = await this.db.$executeRaw`
      UPDATE "integration_sync_jobs"
      SET "status" = 'CANCELLED',
          "started_at" = COALESCE("started_at", ${input.now}),
          "finished_at" = ${input.now},
          "error_code" = ${input.errorCode},
          "error_message" = ${input.errorMessage},
          "updated_at" = ${input.now}
      WHERE "id" = ${id}::uuid
        AND "status"::text IN ('AWAITING_APPROVAL', 'QUEUED', 'RETRY_SCHEDULED')`;
    if (stopped === 1) return 'cancelled';
    const asked = await this.db.integrationSyncJob.updateMany({
      where: { id, status: 'RUNNING' },
      data: { cancelRequestedAt: input.now },
    });
    return asked.count === 1 ? 'requested' : 'finished';
  }

  async activeForConnection(connectionId: string): Promise<{ id: string }[]> {
    return this.db.integrationSyncJob.findMany({
      where: { integrationConnectionId: connectionId, status: { in: ACTIVE } },
      select: { id: true },
    });
  }

  private where(scope: ProjectScope, filter: SyncJobFilter): Prisma.IntegrationSyncJobWhereInput {
    const search = filter.search?.trim();
    return {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.integrationConnectionId
        ? { integrationConnectionId: filter.integrationConnectionId }
        : {}),
      ...(filter.environmentId ? { environmentId: filter.environmentId } : {}),
      ...(filter.provider ? { integrationConnection: { provider: filter.provider } } : {}),
      ...(filter.from || filter.to
        ? {
            createdAt: {
              ...(filter.from ? { gte: filter.from } : {}),
              ...(filter.to ? { lte: filter.to } : {}),
            },
          }
        : {}),
      ...(search
        ? {
            OR: [
              { reason: { contains: search, mode: 'insensitive' as const } },
              {
                integrationConnection: { name: { contains: search, mode: 'insensitive' as const } },
              },
            ],
          }
        : {}),
    };
  }

  async list(
    scope: ProjectScope,
    filter: SyncJobFilter,
    page: { skip: number; take: number },
  ): Promise<{ items: SyncJobDetail[]; total: number }> {
    const where = this.where(scope, filter);
    const [items, total] = await Promise.all([
      this.db.integrationSyncJob.findMany({
        where,
        select: jobSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: page.skip,
        take: page.take,
      }),
      this.db.integrationSyncJob.count({ where }),
    ]);
    return { items, total };
  }

  async attempts(jobId: string, page: { skip: number; take: number }) {
    const where = { syncJobId: jobId };
    const [items, total] = await Promise.all([
      this.db.integrationSyncAttempt.findMany({
        where,
        orderBy: { number: 'desc' },
        skip: page.skip,
        take: page.take,
      }),
      this.db.integrationSyncAttempt.count({ where }),
    ]);
    return { items, total };
  }

  /** Per connection figures for the dashboard. */
  async connectionStats(scope: ProjectScope, connectionId: string) {
    const base = {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      integrationConnectionId: connectionId,
    };
    const [success, failure, pending] = await Promise.all([
      this.db.integrationSyncJob.findFirst({
        where: { ...base, status: 'SUCCEEDED' },
        orderBy: { finishedAt: 'desc' },
        select: { finishedAt: true },
      }),
      this.db.integrationSyncJob.findFirst({
        where: { ...base, status: { in: ['FAILED', 'PARTIAL', 'DEAD_LETTERED'] } },
        orderBy: { finishedAt: 'desc' },
        select: { finishedAt: true },
      }),
      this.db.integrationSyncJob.count({ where: { ...base, status: { in: ACTIVE } } }),
    ]);
    return {
      lastSuccessfulSyncAt: success?.finishedAt ?? null,
      lastFailedSyncAt: failure?.finishedAt ?? null,
      pendingJobs: pending,
    };
  }

  async projectTotals(scope: ProjectScope, since: Date) {
    const base = { workspaceId: scope.workspaceId, projectId: scope.projectId };
    const [pendingJobs, failedLast24Hours] = await Promise.all([
      this.db.integrationSyncJob.count({ where: { ...base, status: { in: ACTIVE } } }),
      this.db.integrationSyncJob.count({
        where: {
          ...base,
          status: { in: ['FAILED', 'DEAD_LETTERED'] },
          finishedAt: { gte: since },
        },
      }),
    ]);
    return { pendingJobs, failedLast24Hours };
  }

  /** Removes finished jobs past retention, oldest first. Attempts go with them. */
  async purgeFinished(before: Date, limit: number): Promise<number> {
    const rows = await this.db.integrationSyncJob.findMany({
      where: {
        status: { in: [...FINISHED_WITH_RESULT, 'CANCELLED'] },
        finishedAt: { lt: before },
      },
      select: { id: true },
      orderBy: { finishedAt: 'asc' },
      take: limit,
    });
    if (rows.length === 0) return 0;
    const result = await this.db.integrationSyncJob.deleteMany({
      where: { id: { in: rows.map((r) => r.id) } },
    });
    return result.count;
  }
}
