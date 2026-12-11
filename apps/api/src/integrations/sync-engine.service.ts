import { Injectable, Logger } from '@nestjs/common';
import {
  createRepositories,
  getConstraintViolation,
  type IntegrationConnectionRecord,
  type MappingRecord,
  type ProjectScope,
  type Repositories,
  type SyncJobDetail,
  withTransaction,
  createAuthorizedProjectScope,
} from '@envvault/database';
import {
  AUTOMATION_ERROR_CODES,
  AUTOMATION_LIMITS,
  INTEGRATION_ERROR_CODES,
  INTEGRATION_LIMITS,
  NOTIFICATION_TYPES,
  SYNC_ENGINE,
} from '@envvault/shared';
import { ApiException } from '../common/api-exception.js';
import { uuidV7 } from '../common/uuid-v7.js';
import { DatabaseService } from '../database/database.service.js';
import { currentEnvironmentPermissions } from '../auth/current-access.js';
import type { AuthorizedEnvironment } from '../auth/principal.js';
import type { ProjectCaller } from '../intelligence/environment-access.service.js';
import { hourBucket, NotificationsService } from '../notifications/notifications.service.js';
import { SecretVault } from '../secrets/secret-vault.service.js';
import { backgroundCaller, backgroundEnvironment } from './actor-access.js';
import { IntegrationsService } from './integrations.service.js';
import { approvalSummary, gateFor } from './sync-approval.js';
import {
  decide,
  decideResumed,
  type PlannedItem,
  type SnapshotItem,
  snapshotOf,
  type SyncDecision,
} from './sync-plan.js';
import { type PlannedSync, SyncPlanner } from './sync-planner.service.js';
import {
  afterTransientFailure,
  countOutcomes,
  type ItemResult,
  isTransient,
  mergeResults,
  stopsRun,
} from './sync-result.js';
import { targetLabel } from './sync-gates.js';
import { ProviderError, type VariableWrite, type VercelClient } from './vercel-client.js';

const RETRY_DELAYS_MS = [500, 1500];
const COMMENT = 'Managed by EnvVault. Edit it in EnvVault, not here.';
const HEARTBEAT_EVERY_MS = 20_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The lease moved to another worker: this one must stop without touching the job. */
class LeaseLost extends Error {}

type Ending =
  | { kind: 'finished'; results: ItemResult[]; stop: Stop | null }
  | { kind: 'cancelled'; results: ItemResult[]; code: string | null; message: string }
  | { kind: 'failed'; results: ItemResult[]; code: string; message: string }
  | {
      kind: 'transient';
      results: ItemResult[];
      code: string;
      message: string;
      retryAfter: number | null;
    }
  | { kind: 'parked'; plan: PlannedSync; mapping: MappingRecord; required: number };

interface Stop {
  code: string;
  message: string;
  retryAfter: number | null;
}

interface Run {
  job: SyncJobDetail;
  workerId: string;
  scope: ProjectScope;
  connection: IntegrationConnectionRecord | null;
  mapping: MappingRecord | null;
  lastBeat: number;
}

interface JobSummary {
  counts?: Record<string, number>;
  items?: ItemResult[];
  /** The attempt that parked for approval, so the next one is not treated as a resume. */
  approvalAttempt?: number;
}

const summaryOf = (job: SyncJobDetail) => (job.summary ?? {}) as JobSummary;

/** This attempt continues earlier work, so its plan may differ because of EnvVault's own writes. */
const isResumed = (job: SyncJobDetail) => job.attempt > (summaryOf(job).approvalAttempt ?? 0) + 1;

/**
 * Runs claimed jobs. Writes to a provider and to PostgreSQL can never be one
 * transaction, so a run is built to be repeated: each write is marked in flight
 * first and recorded after, a resumed run recomputes its plan, and anything it
 * cannot prove is its own is reported, not overwritten. See
 * docs/integrations/sync-engine.md.
 */
@Injectable()
export class SyncEngine {
  private readonly logger = new Logger(SyncEngine.name);
  private stopping = false;

  constructor(
    private readonly database: DatabaseService,
    private readonly integrations: IntegrationsService,
    private readonly planner: SyncPlanner,
    private readonly vault: SecretVault,
    private readonly notifications: NotificationsService,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  /** Stops between writes on shutdown; the job waits for its next attempt. */
  shutdown(): void {
    this.stopping = true;
  }

  /** Null when nothing is eligible, or another worker won the connection. */
  async claim(workerId: string, jobId?: string): Promise<string | null> {
    try {
      return await this.repos.syncJobs.claim({
        workerId,
        now: new Date(),
        leaseSeconds: SYNC_ENGINE.leaseSeconds,
        ...(jobId ? { jobId } : {}),
      });
    } catch (error) {
      if (getConstraintViolation(error)?.constraint === 'integration_sync_jobs_running_key') {
        return null;
      }
      throw error;
    }
  }

  /** Runs one claimed job to the end of its attempt. Never throws for a job's own failure. */
  async run(jobId: string, workerId: string): Promise<void> {
    const job = await this.repos.syncJobs.byId(jobId);
    if (job?.leaseOwner !== workerId) return;
    const run: Run = {
      job,
      workerId,
      scope: createAuthorizedProjectScope(job.workspaceId, job.projectId),
      connection: null,
      mapping: null,
      lastBeat: Date.now(),
    };
    let ending: Ending;
    try {
      ending = await this.execute(run);
    } catch (error) {
      if (error instanceof LeaseLost) {
        this.logger.warn(`Job ${jobId} moved to another worker; stopping`);
        return;
      }
      ending = this.unexpected(error);
    }
    await this.conclude(run, ending);
  }

  private unexpected(error: unknown): Ending {
    if (error instanceof ApiException) {
      return { kind: 'failed', results: [], code: error.code, message: error.message };
    }
    if (error instanceof ProviderError) return this.providerEnding(error, []);
    // Nothing from the error reaches the job: it could carry a value or a token.
    this.logger.error(
      `Job failed unexpectedly (${error instanceof Error ? error.name : 'unknown'})`,
    );
    return {
      kind: 'transient',
      results: [],
      code: 'INTERNAL_ERROR',
      message: 'The synchronisation stopped on an internal error',
      retryAfter: null,
    };
  }

  private providerEnding(error: ProviderError, results: ItemResult[]): Ending {
    const message = 'The provider stopped the synchronisation';
    return isTransient(error.code)
      ? {
          kind: 'transient',
          results,
          code: error.code,
          message,
          retryAfter: error.retryAfterSeconds,
        }
      : { kind: 'failed', results, code: error.code, message };
  }

  /* -------------------------------------------------------------- execution */

  private async execute(run: Run): Promise<Ending> {
    const { job, scope } = run;
    const repos = this.repos;
    const connection = await repos.integrations.getConnection(scope, job.integrationConnectionId);
    run.connection = connection;
    if (!connection || connection.disconnectedAt || connection.status === 'DISABLED') {
      return this.refused(
        INTEGRATION_ERROR_CODES.INTEGRATION_DISABLED,
        'The integration is disabled',
      );
    }
    const mapping = job.mappingId
      ? await repos.integrations.getMapping(scope, connection.id, job.mappingId)
      : null;
    run.mapping = mapping;
    if (!mapping || mapping.environment.deletedAt) {
      return {
        kind: 'cancelled',
        results: [],
        code: AUTOMATION_ERROR_CODES.MAPPING_REMOVED,
        message: 'The mapping no longer exists',
      };
    }
    const actor = await this.authorize(run, mapping);
    if ('kind' in actor) return actor;
    const { caller, environment } = actor;

    const client = await this.integrations.client(scope, connection);
    let planned: PlannedSync;
    try {
      planned = await this.planner.plan(environment.scope, connection, mapping, client);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      await this.noteProviderFailure(run, error);
      return this.providerEnding(error, []);
    }

    const decisions = await this.decisions(run, planned);
    if (decisions === 'changed') {
      return {
        kind: 'cancelled',
        results: [],
        code: INTEGRATION_ERROR_CODES.SYNC_PLAN_CHANGED,
        message: 'The plan changed after it was confirmed',
      };
    }
    const results: ItemResult[] = [];
    const mutations = decisions.filter((d) => d.operation !== 'none');
    if (mutations.length > 0) {
      const gate = await this.approvalGate(run, mapping, environment, planned);
      if (gate) return gate;
    }

    const uncertain = new Set(await repos.syncJobs.uncertainKeys(job.id));
    const untouched = (d: SyncDecision): ItemResult => {
      const conflictLeftOpen = d.item.action === 'conflict' && uncertain.has(d.item.key);
      return {
        key: d.item.key,
        action: d.item.action,
        outcome: conflictLeftOpen
          ? 'uncertain'
          : d.item.action === 'unchanged'
            ? 'unchanged'
            : 'skipped',
        errorCode: conflictLeftOpen ? AUTOMATION_ERROR_CODES.OUTCOME_UNCERTAIN : null,
      };
    };
    results.push(...decisions.filter((d) => d.operation === 'none').map(untouched));

    const stop = await this.write(
      run,
      mapping,
      caller,
      environment,
      planned,
      client,
      mutations,
      results,
    );
    if (stop === 'cancelled') {
      return {
        kind: 'cancelled',
        results,
        code: null,
        message: 'Cancelled before every variable was written',
      };
    }
    if (stop && isTransient(stop.code)) {
      return { kind: 'transient', results, ...stop };
    }
    return { kind: 'finished', results, stop };
  }

  private refused(code: string, message: string): Ending {
    return { kind: 'failed', results: [], code, message };
  }

  /** Steps 3 and 4: the initiator's access as stored now, never as it was when queued. */
  private async authorize(
    run: Run,
    mapping: MappingRecord,
  ): Promise<{ caller: ProjectCaller; environment: AuthorizedEnvironment } | Ending> {
    const { job, scope } = run;
    const repos = this.repos;
    const denied = async (missing: string[]): Promise<Ending> => {
      await repos.audit.appendSystem({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        environmentId: job.environmentId,
        action: 'integration.sync_refused',
        outcome: 'DENIED',
        resourceType: 'integration',
        resourceId: job.integrationConnectionId,
        metadata: { jobId: job.id, ruleId: job.ruleId, actorUserId: job.requestedById, missing },
      });
      return this.refused(
        AUTOMATION_ERROR_CODES.ACTOR_NOT_AUTHORIZED,
        'The person this run acts for no longer has the access it needs',
      );
    };
    if (!job.requestedById) return denied(['actor']);
    const caller = await backgroundCaller(
      repos,
      scope.workspaceId,
      scope.projectId,
      job.requestedById,
      `job-${job.id}`,
    );
    if (!caller?.project.permissions.has('integration:manage')) {
      return denied(['integration:manage']);
    }
    const environment = await backgroundEnvironment(repos, caller, mapping.environment.id);
    if (!environment || environment.archived) return denied(['environment']);
    const missing = ['secret:read', 'secret:export'].filter((p) => !environment.permissions.has(p));
    if (missing.length > 0) return denied(missing);
    return { caller, environment };
  }

  private async decisions(run: Run, planned: PlannedSync): Promise<SyncDecision[] | 'changed'> {
    const { job } = run;
    const options = { overwrite: job.overwrite, removeManaged: job.removeManaged };
    const snapshot = job.planSnapshot as unknown as SnapshotItem[];
    if (job.retryOfJobId || isResumed(job)) {
      return decideResumed(snapshot, planned.plan.items, options) ?? 'changed';
    }
    if (job.planHash) {
      return planned.plan.hash === job.planHash ? decide(planned.plan.items, options) : 'changed';
    }
    // A run started by automation: nothing was previewed, so this plan is the one to confirm.
    const saved = await this.repos.syncJobs.savePlan(
      job.id,
      run.workerId,
      planned.plan.hash,
      snapshotOf(planned.plan.items),
    );
    if (!saved) throw new LeaseLost();
    job.planHash = planned.plan.hash;
    return decide(planned.plan.items, options);
  }

  /** Step 5. Evaluated at execution, so a policy change while queued applies. */
  private async approvalGate(
    run: Run,
    mapping: MappingRecord,
    environment: AuthorizedEnvironment,
    planned: PlannedSync,
  ): Promise<Ending | null> {
    const { job, scope } = run;
    const repos = this.repos;
    const now = new Date();
    const required = await gateFor(repos, job, mapping, environment, now);
    if (required === 0) return null;
    const approval = await repos.integrationApprovals.forJob(job.id);
    if (!approval) return { kind: 'parked', plan: planned, mapping, required };
    const refuse = (code: string, message: string): Ending => ({
      kind: 'cancelled',
      results: [],
      code,
      message,
    });
    if (approval.status !== 'APPROVED') {
      return refuse(AUTOMATION_ERROR_CODES.APPROVAL_REQUIRED, 'This run has not been approved');
    }
    if (approval.expiresAt.getTime() <= now.getTime()) {
      return refuse(AUTOMATION_ERROR_CODES.APPROVAL_EXPIRED, 'The approval expired before the run');
    }
    // A resumed run differs only by its own writes, and decideResumed held it to the versions.
    if (!isResumed(job) && approval.subjectHash !== planned.plan.hash) {
      return refuse(
        INTEGRATION_ERROR_CODES.SYNC_PLAN_CHANGED,
        'The approval covers a different plan',
      );
    }
    let valid = 0;
    for (const decision of approval.decisions) {
      if (decision.decision !== 'APPROVED') continue;
      const held = await currentEnvironmentPermissions(repos, decision.reviewerId, {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        environmentId: mapping.environment.id,
      });
      if (held.has('change_request:review')) valid += 1;
    }
    if (valid < required) {
      return refuse(
        AUTOMATION_ERROR_CODES.APPROVAL_REQUIRED,
        'The approvals no longer meet what this environment requires',
      );
    }
    return null;
  }

  /** Steps 6 to 9, in bounded batches with authorization checked again before each. */
  private async write(
    run: Run,
    mapping: MappingRecord,
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    planned: PlannedSync,
    client: VercelClient,
    mutations: SyncDecision[],
    results: ItemResult[],
  ): Promise<Stop | 'cancelled' | null> {
    const { job, scope } = run;
    const repos = this.repos;
    const envKeys = { ...scope, environmentId: environment.scope.environmentId };
    const notAttempted = (from: number) => {
      for (const d of mutations.slice(from)) {
        results.push({
          key: d.item.key,
          action: d.item.action,
          outcome: 'not_attempted',
          errorCode: null,
        });
      }
    };
    const ctx = { principal: caller.principal, environment, requestId: caller.requestId };

    for (let start = 0; start < mutations.length; start += SYNC_ENGINE.batchSize) {
      const batch = mutations.slice(start, start + SYNC_ENGINE.batchSize);
      const check = await this.checkpoint(run, true);
      if (check === 'cancelled') {
        notAttempted(start);
        return 'cancelled';
      }
      if (check === 'stopping') {
        notAttempted(start);
        return {
          code: AUTOMATION_ERROR_CODES.WORKER_LOST,
          message: 'The worker shut down',
          retryAfter: null,
        };
      }
      const held = await currentEnvironmentPermissions(repos, caller.principal.userId, envKeys);
      const connection = await repos.integrations.getConnection(scope, job.integrationConnectionId);
      if (!held.has('secret:read') || !held.has('secret:export')) {
        notAttempted(start);
        return {
          code: AUTOMATION_ERROR_CODES.ACTOR_NOT_AUTHORIZED,
          message: 'Access was removed during the run',
          retryAfter: null,
        };
      }
      if (!connection || connection.status === 'DISABLED' || connection.disconnectedAt) {
        notAttempted(start);
        return {
          code: INTEGRATION_ERROR_CODES.INTEGRATION_DISABLED,
          message: 'The integration was disabled during the run',
          retryAfter: null,
        };
      }

      const values = new Map<string, string>();
      const stale = new Set<string>();
      try {
        const ids = batch.flatMap((d) =>
          d.item.secretId && d.operation !== 'delete' && d.operation !== 'forget'
            ? [d.item.secretId]
            : [],
        );
        if (ids.length > 0) {
          const rows = await repos.secretBulk.forExport(
            environment.scope,
            ids,
            INTEGRATION_LIMITS.maxSyncVariables,
          );
          const planVersion = new Map(batch.map((d) => [d.item.secretId, d.item.versionId]));
          for (const row of rows) {
            if (!row.stored) continue;
            // A newer version than the one confirmed is left for the next run.
            if (row.stored.versionId !== planVersion.get(row.id)) {
              stale.add(row.id);
              continue;
            }
            values.set(
              row.id,
              await this.vault.open(ctx, row.id, row.stored, {
                key: row.key,
                attempted: 'integration.synced',
              }),
            );
          }
          // Recorded before anything leaves EnvVault; refused if it cannot be recorded.
          await this.vault.auditRead(
            ctx,
            'integration.values_exported',
            environment.scope.environmentId,
            {
              provider: 'vercel',
              jobId: job.id,
              mappingId: mapping.id,
              target: mapping.target,
              count: values.size,
              ruleId: job.ruleId,
              attempt: job.attempt,
            },
            'environment',
            [...values.keys()],
          );
        }

        for (const [index, decision] of batch.entries()) {
          const { item } = decision;
          if (item.secretId && stale.has(item.secretId)) {
            results.push({
              key: item.key,
              action: item.action,
              outcome: 'skipped',
              errorCode: INTEGRATION_ERROR_CODES.SYNC_PLAN_CHANGED,
            });
            continue;
          }
          const beat = await this.checkpoint(run, false);
          if (beat === 'cancelled') {
            notAttempted(start + index);
            return 'cancelled';
          }
          try {
            await repos.syncJobs.setInFlight(job.id, job.attempt, item.key);
            await this.apply(client, planned.project.id, mapping, item, decision, values, job);
            await repos.syncJobs.setInFlight(job.id, job.attempt, null);
            results.push({
              key: item.key,
              action: item.action,
              outcome:
                decision.operation === 'delete' || decision.operation === 'forget'
                  ? 'removed'
                  : 'written',
              errorCode: null,
            });
          } catch (error) {
            if (!(error instanceof ProviderError)) throw error;
            // A refused write did not land; only a crash leaves one in doubt.
            await repos.syncJobs.setInFlight(job.id, job.attempt, null);
            results.push({
              key: item.key,
              action: item.action,
              outcome: 'failed',
              errorCode: error.code,
            });
            if (stopsRun(error.code)) {
              await this.noteProviderFailure(run, error);
              notAttempted(start + index + 1);
              return {
                code: error.code,
                message: 'The provider stopped the synchronisation',
                retryAfter: error.retryAfterSeconds,
              };
            }
          }
        }
      } catch (error) {
        if (error instanceof ApiException) {
          notAttempted(start);
          return { code: error.code, message: 'Values could not be read', retryAfter: null };
        }
        throw error;
      } finally {
        values.clear();
      }
    }
    return null;
  }

  private async noteProviderFailure(run: Run, error: ProviderError): Promise<void> {
    if (isTransient(error.code)) return;
    await this.integrations
      .noteFailure(run.scope, run.job.integrationConnectionId, error)
      .catch(() => undefined);
  }

  /** Renews the lease. Before a batch it always does; between writes, when it is due. */
  private async checkpoint(
    run: Run,
    force: boolean,
  ): Promise<'cancelled' | 'stopping' | 'continue'> {
    if (!force && Date.now() - run.lastBeat < HEARTBEAT_EVERY_MS) return 'continue';
    const beat = await this.repos.syncJobs.heartbeat(
      run.job.id,
      run.workerId,
      new Date(),
      SYNC_ENGINE.leaseSeconds,
    );
    if (!beat) throw new LeaseLost();
    run.lastBeat = Date.now();
    if (beat.cancelRequested) return 'cancelled';
    return this.stopping ? 'stopping' : 'continue';
  }

  private variable(mapping: MappingRecord, item: PlannedItem, value: string): VariableWrite {
    const base = {
      key: item.key,
      value,
      type: item.sensitive ? ('sensitive' as const) : ('encrypted' as const),
      comment: COMMENT,
    };
    if (mapping.target === 'CUSTOM')
      return { ...base, customEnvironmentIds: [mapping.customEnvironmentId ?? ''] };
    return {
      ...base,
      target: [mapping.target.toLowerCase() as 'development' | 'preview' | 'production'],
      ...(mapping.gitBranch ? { gitBranch: mapping.gitBranch } : {}),
    };
  }

  /** One provider write, retried only when repeating it is harmless (update, delete). */
  private async apply(
    client: VercelClient,
    projectId: string,
    mapping: MappingRecord,
    item: PlannedItem,
    decision: SyncDecision,
    values: Map<string, string>,
    job: SyncJobDetail,
  ): Promise<void> {
    const repos = this.repos;
    const { operation } = decision;
    if (operation === 'none') return;
    if (operation === 'forget') {
      await repos.integrations.forgetManaged(mapping.id, item.key);
      return;
    }
    const attempt = async <T>(call: () => Promise<T>, repeatable: boolean): Promise<T> => {
      for (let i = 0; ; i++) {
        try {
          return await call();
        } catch (error) {
          const transient =
            error instanceof ProviderError &&
            error.code === INTEGRATION_ERROR_CODES.PROVIDER_UNAVAILABLE;
          if (!repeatable || !transient || i >= RETRY_DELAYS_MS.length) throw error;
          await pause(RETRY_DELAYS_MS[i] ?? 1000);
        }
      }
    };
    if (operation === 'delete') {
      const id = item.providerVariableId ?? '';
      await attempt(
        () => client.remove(projectId, id, mapping.customEnvironmentId ?? undefined),
        true,
      ).catch((error: unknown) => {
        // Already gone is the outcome a removal wants.
        if (
          error instanceof ProviderError &&
          error.code === INTEGRATION_ERROR_CODES.PROVIDER_NOT_FOUND
        )
          return;
        throw error;
      });
      await repos.integrations.forgetManaged(mapping.id, item.key);
      return;
    }
    const value = item.secretId ? values.get(item.secretId) : undefined;
    if (value === undefined)
      throw new ProviderError(INTEGRATION_ERROR_CODES.PROVIDER_REJECTED, null);
    const write = this.variable(mapping, item, value);
    const written =
      operation === 'create'
        ? // Not repeated: an unanswered create may have succeeded; the next plan shows it.
          await attempt(() => client.create(projectId, write), false)
        : await attempt(
            () =>
              client.update(projectId, item.providerVariableId ?? '', {
                key: write.key,
                value: write.value,
                type: write.type,
                comment: COMMENT,
              }),
            true,
          );
    await repos.integrations.recordManaged(job.workspaceId, mapping.id, {
      key: item.key,
      providerVariableId: written.id,
      providerUpdatedAt: BigInt(written.updatedAt),
      secretVersionId: item.versionId,
      jobId: job.id,
    });
  }

  /* -------------------------------------------------------------- conclusion */

  /** Steps 10 to 12: the job, its attempt and the audit event land together or not at all. */
  private async conclude(run: Run, ending: Ending): Promise<void> {
    const { job, workerId, scope } = run;
    const now = new Date();
    if (ending.kind === 'parked') {
      await this.park(run, ending, now);
      return;
    }
    const prior = summaryOf(job);
    const results = mergeResults(prior.items ?? [], ending.results);
    const counts = countOutcomes(results);
    const written = (counts.written ?? 0) + (counts.removed ?? 0);
    const unfinished = (counts.failed ?? 0) + (counts.not_attempted ?? 0) + (counts.uncertain ?? 0);

    let status:
      'SUCCEEDED' | 'PARTIAL' | 'FAILED' | 'CANCELLED' | 'RETRY_SCHEDULED' | 'DEAD_LETTERED';
    let code: string | null = null;
    let message: string | null = null;
    let scheduledAt: Date | undefined;
    let retryAfterSeconds: number | null = null;
    switch (ending.kind) {
      case 'cancelled':
        status = 'CANCELLED';
        code = ending.code;
        message = ending.message;
        break;
      case 'failed':
        status = written > 0 ? 'PARTIAL' : 'FAILED';
        code = ending.code;
        message = ending.message;
        break;
      case 'transient': {
        const next = afterTransientFailure(job.attempt, job.maxAttempts, ending.retryAfter);
        status = next.status;
        code = ending.code;
        message = ending.message;
        retryAfterSeconds = ending.retryAfter;
        if (next.status === 'RETRY_SCHEDULED') {
          scheduledAt = new Date(now.getTime() + next.delaySeconds * 1000);
        }
        break;
      }
      default:
        status = unfinished === 0 ? 'SUCCEEDED' : written > 0 ? 'PARTIAL' : 'FAILED';
        if (unfinished > 0) {
          const first = results.find((r) => r.errorCode)?.errorCode ?? null;
          code = ending.stop?.code ?? first ?? 'FAILED';
          message = ending.stop?.message ?? 'Some variables were not written';
        }
    }

    const attemptStatus =
      status === 'SUCCEEDED'
        ? 'SUCCEEDED'
        : status === 'PARTIAL'
          ? 'PARTIAL'
          : status === 'CANCELLED'
            ? 'CANCELLED'
            : 'FAILED';
    const summary = {
      ...prior,
      counts,
      items: results,
      retryAfterSeconds,
      redeployRequired: written > 0,
    };
    const stored = await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      const finished = await repos.syncJobs.finish(job.id, workerId, job.attempt, {
        status,
        attemptStatus,
        summary,
        counts,
        errorCode: code,
        errorMessage: message,
        now,
        ...(scheduledAt ? { scheduledAt } : {}),
      });
      if (!finished) return false;
      if (written > 0 && job.mappingId && run.mapping) {
        await repos.integrations.markMappingSynced(job.mappingId, now);
        await repos.integrations.updateConnection(scope, job.integrationConnectionId, {
          lastSyncedAt: now,
        });
      }
      const event = {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        environmentId: job.environmentId,
        action: 'integration.synced',
        outcome: status === 'SUCCEEDED' ? ('SUCCESS' as const) : ('FAILURE' as const),
        resourceType: 'integration',
        resourceId: job.integrationConnectionId,
        requestId: `job-${job.id}`,
        metadata: {
          jobId: job.id,
          mappingId: job.mappingId,
          status,
          trigger: job.trigger,
          ruleId: job.ruleId,
          attempt: job.attempt,
          target: run.mapping?.target ?? null,
          written: counts.written ?? 0,
          removed: counts.removed ?? 0,
          failed: counts.failed ?? 0,
          skipped: counts.skipped ?? 0,
          errorCode: code,
        },
      };
      if (job.ruleId || !job.requestedById) await repos.audit.appendSystem(event);
      else await repos.audit.append({ ...event, actorUserId: job.requestedById });
      return true;
    });
    if (!stored) return;
    await this.afterFinish(run, status, code, now);
  }

  private async park(
    run: Run,
    ending: Extract<Ending, { kind: 'parked' }>,
    now: Date,
  ): Promise<void> {
    const { job, workerId, scope } = run;
    const { mapping } = ending;
    const summary = { ...summaryOf(job), approvalAttempt: job.attempt };
    const stored = await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      const finished = await repos.syncJobs.finish(job.id, workerId, job.attempt, {
        status: 'AWAITING_APPROVAL',
        attemptStatus: 'CANCELLED',
        summary,
        counts: {},
        errorCode: AUTOMATION_ERROR_CODES.APPROVAL_REQUIRED,
        errorMessage: 'Waiting for a reviewer',
        now,
      });
      if (!finished) return false;
      await repos.integrationApprovals.create({
        id: uuidV7(),
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        integrationConnectionId: job.integrationConnectionId,
        environmentId: job.environmentId,
        mappingId: mapping.id,
        kind: 'SYNC_RUN',
        syncJobId: job.id,
        subjectHash: ending.plan.plan.hash,
        target: targetLabel(mapping),
        summary: approvalSummary(ending.plan.plan.items),
        requiredApprovals: ending.required,
        requestedById: job.requestedById,
        expiresAt: new Date(now.getTime() + AUTOMATION_LIMITS.approvalTtlHours * 3_600_000),
      });
      await repos.audit.appendSystem({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        environmentId: job.environmentId,
        action: 'integration.approval_requested',
        outcome: 'SUCCESS',
        resourceType: 'integration',
        resourceId: job.integrationConnectionId,
        metadata: { jobId: job.id, ruleId: job.ruleId, trigger: job.trigger },
      });
      return true;
    });
    if (!stored) return;
    await this.notifications.notify({
      scope,
      type: NOTIFICATION_TYPES.approvalRequired,
      title: 'A synchronisation needs your approval',
      body: `${mapping.environment.name} to ${targetLabel(mapping)} is waiting for a reviewer.`,
      path: 'integrations/approvals',
      dedupe: `${NOTIFICATION_TYPES.approvalRequired}:${job.id}`,
      audience: { permission: 'change_request:review', environmentId: job.environmentId },
    });
  }

  private async afterFinish(
    run: Run,
    status: string,
    code: string | null,
    now: Date,
  ): Promise<void> {
    const { job, scope } = run;
    const repos = this.repos;
    const failed = status === 'FAILED' || status === 'PARTIAL' || status === 'DEAD_LETTERED';
    let failures = 0;
    if (job.ruleId && status !== 'RETRY_SCHEDULED' && status !== 'CANCELLED') {
      failures = await repos.automationRules.recordResult(job.ruleId, !failed);
      if (failures >= SYNC_ENGINE.repeatedFailures) {
        const rule = await repos.automationRules.byId(job.ruleId);
        if (rule?.failurePolicy === 'PAUSE_RULE' && !rule.pausedAt) {
          await repos.automationRules.pause(job.ruleId, code ?? 'REPEATED_FAILURES', now);
        }
      }
    }
    if (!failed) return;
    const audience = { permission: 'integration:manage' };
    const where = run.mapping
      ? `${run.mapping.environment.name} to ${targetLabel(run.mapping)}`
      : 'A mapping';
    const path = `integrations/jobs/${job.id}`;
    if (status === 'DEAD_LETTERED') {
      await this.notifications.notify({
        scope,
        type: NOTIFICATION_TYPES.deadLettered,
        title: 'A synchronisation ran out of attempts',
        body: `${where} failed ${String(job.attempt)} times (${code ?? 'unknown'}). Retry it once the cause is fixed.`,
        path,
        dedupe: `${NOTIFICATION_TYPES.deadLettered}:${job.id}`,
        users: [job.requestedById],
        audience,
      });
      return;
    }
    if (failures >= SYNC_ENGINE.repeatedFailures) {
      await this.notifications.notify({
        scope,
        type: NOTIFICATION_TYPES.repeatedFailures,
        title: 'An automation rule keeps failing',
        body: `${job.rule?.name ?? 'A rule'} failed ${String(failures)} times in a row (${code ?? 'unknown'}).`,
        path: 'integrations/automation',
        dedupe: `${NOTIFICATION_TYPES.repeatedFailures}:${job.ruleId ?? job.id}:${String(hourBucket(now))}`,
        users: [job.requestedById],
        audience,
      });
      return;
    }
    await this.notifications.notify({
      scope,
      type: NOTIFICATION_TYPES.syncFailed,
      title: status === 'PARTIAL' ? 'A synchronisation partly failed' : 'A synchronisation failed',
      body: `${where} ended with ${code ?? 'an error'}.`,
      path,
      dedupe: `${NOTIFICATION_TYPES.syncFailed}:${job.integrationConnectionId}:${job.mappingId ?? 'none'}:${String(hourBucket(now))}`,
      users: [job.requestedById],
    });
  }

  /* ---------------------------------------------------------------- recovery */

  /**
   * Picks up jobs whose worker died. The lease owner is passed back to `finish`,
   * so a worker that was only slow and finishes first wins. The job waits for a
   * normal attempt, which recomputes the plan: writes that landed appear as
   * unchanged, and one left in doubt appears as a conflict, never overwritten.
   */
  async recoverExpired(now: Date, limit: number): Promise<number> {
    const repos = this.repos;
    const expired = await repos.syncJobs.expired(now, limit);
    let recovered = 0;
    for (const row of expired) {
      if (!row.leaseOwner) continue;
      const job = await repos.syncJobs.byId(row.id);
      if (!job) continue;
      const inFlight = await repos.syncJobs.attemptInFlightKey(row.id, row.attempt);
      const code = inFlight
        ? AUTOMATION_ERROR_CODES.OUTCOME_UNCERTAIN
        : AUTOMATION_ERROR_CODES.WORKER_LOST;
      const message = inFlight
        ? 'The worker stopped during a provider write'
        : 'The worker stopped responding';
      const next = afterTransientFailure(row.attempt, job.maxAttempts, null);
      const moved = await withTransaction(this.database.client, async (tx) => {
        const txRepos = createRepositories(tx);
        const finished = await txRepos.syncJobs.finish(row.id, row.leaseOwner ?? '', row.attempt, {
          status: next.status,
          attemptStatus: 'LOST',
          summary: job.summary as Record<string, unknown>,
          counts: {},
          errorCode: code,
          errorMessage: message,
          now,
          keepInFlightKey: true,
          ...(next.status === 'RETRY_SCHEDULED'
            ? { scheduledAt: new Date(now.getTime() + next.delaySeconds * 1000) }
            : {}),
        });
        if (!finished) return false;
        await txRepos.audit.appendSystem({
          workspaceId: job.workspaceId,
          projectId: job.projectId,
          environmentId: job.environmentId,
          action: 'integration.sync_recovered',
          outcome: 'FAILURE',
          resourceType: 'integration',
          resourceId: job.integrationConnectionId,
          metadata: { jobId: job.id, attempt: row.attempt, status: next.status, errorCode: code },
        });
        return true;
      });
      if (!moved) continue;
      recovered += 1;
      if (next.status === 'DEAD_LETTERED') {
        await this.notifications.notify({
          scope: { workspaceId: job.workspaceId, projectId: job.projectId },
          type: NOTIFICATION_TYPES.deadLettered,
          title: 'A synchronisation ran out of attempts',
          body: `Its worker stopped ${String(row.attempt)} times (${code}).`,
          path: `integrations/jobs/${job.id}`,
          dedupe: `${NOTIFICATION_TYPES.deadLettered}:${job.id}`,
          users: [job.requestedById],
          audience: { permission: 'integration:manage' },
        });
      }
    }
    return recovered;
  }
}
