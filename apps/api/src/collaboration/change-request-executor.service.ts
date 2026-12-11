import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import {
  type ChangeRequestRecord,
  createRepositories,
  getConstraintViolation,
  type NewSecretVersion,
  type SecretRecord,
  type StoredChangeRequestItem,
  withTransaction,
} from '@envvault/database';
import {
  type applyChangeRequestInputSchema,
  type ChangeRequest,
  COLLABORATION_ERROR_CODES,
  INTELLIGENCE_ERROR_CODES,
  NOTIFICATION_TYPES,
  SECRET_ERROR_CODES,
  secretValueProblem,
} from '@envvault/shared';
import type { z } from 'zod';
import { currentEnvironmentPermissions } from '../auth/current-access.js';
import type { AuthorizedEnvironment } from '../auth/principal.js';
import { ApiException } from '../common/api-exception.js';
import { uuidV7 } from '../common/uuid-v7.js';
import { DatabaseService } from '../database/database.service.js';
import {
  EnvironmentAccessService,
  type ProjectCaller,
} from '../intelligence/environment-access.service.js';
import { SnapshotService } from '../intelligence/snapshot.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import {
  SecretAuthorizationService,
  type SecretRequestContext,
} from '../secrets/secret-authorization.service.js';
import { errorLabel, KEY_UNIQUE_INDEX, SecretVault } from '../secrets/secret-vault.service.js';
import { canApplyKind, environmentForRequest } from './access.js';
import {
  approvalsNeeded,
  ChangeRequestsService,
  fail,
  forbidden,
  invalidState,
  scopeOf,
} from './change-requests.service.js';
import { proposalDigest } from './proposal.js';

type ApplyInput = z.output<typeof applyChangeRequestInputSchema>;

/** The environment moved on since the proposal was written. Names only. */
class ProposalConflict extends Error {
  constructor(readonly keys: string[]) {
    super('conflict');
  }
}

const CONFLICT_CODES: ReadonlySet<string> = new Set([
  SECRET_ERROR_CODES.SECRET_CONFLICT,
  SECRET_ERROR_CODES.SECRET_KEY_TAKEN,
  SECRET_ERROR_CODES.SECRET_NOT_DELETED,
  INTELLIGENCE_ERROR_CODES.SNAPSHOT_STALE,
  INTELLIGENCE_ERROR_CODES.SNAPSHOT_RESTORE_BLOCKED,
]);

interface Outcome {
  status: 'APPLIED' | 'CONFLICTED' | 'FAILED';
  detail: { code: string | null; message: string | null; applied: number; conflicts: string[] };
}

interface Step {
  item: StoredChangeRequestItem;
  record: SecretRecord | null;
  secretId: string;
  version: NewSecretVersion | null;
  restoredVersion: number | null;
}

const ATTEMPTED = 'change_request.applied';

/**
 * Applies an approved change request, once.
 *
 * The request is locked and moved to EXECUTING only after everything is
 * verified again from the database: its state and expiry, the revision and
 * digest the applier saw, the applier's right to apply, and that enough
 * reviewers who are still eligible approved this exact revision. A second
 * apply then finds it no longer APPROVED. Secret changes are written in one
 * transaction together with the move to APPLIED, through the same vault and
 * repositories as direct writes, so history stays append only. A snapshot
 * restore does the same through hooks inside the restore transaction. Whatever
 * goes wrong after the start is recorded as CONFLICTED or FAILED; nothing is
 * left half applied, and a request is never recorded as failed when its change
 * was committed.
 */
@Injectable()
export class ChangeRequestExecutor {
  private readonly logger = new Logger(ChangeRequestExecutor.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly vault: SecretVault,
    private readonly authorization: SecretAuthorizationService,
    private readonly access: EnvironmentAccessService,
    private readonly snapshots: SnapshotService,
    private readonly requests: ChangeRequestsService,
    private readonly notifications: NotificationsService,
  ) {}

  async apply(caller: ProjectCaller, id: string, input: ApplyInput): Promise<ChangeRequest> {
    const { record: seen, environment } = await this.requests.load(caller, id);
    if (seen.kind === 'ACCESS_GRANT') {
      throw invalidState('An access request is granted when it is approved.');
    }
    if (seen.kind === 'SECRET_ROTATION') {
      throw invalidState('A rotation starts by itself when its request is approved.');
    }
    const denied = () =>
      forbidden(
        environment.isProtected
          ? 'This environment is protected. Applying change requests must be granted to you on it directly.'
          : undefined,
      );
    if (!canApplyKind(seen.kind, environment)) {
      await this.requests.audit(
        this.vault.repos,
        caller,
        seen,
        ATTEMPTED,
        {
          reason: 'permission',
        },
        'DENIED',
      );
      throw denied();
    }
    if (environment.archived) throw invalidState('This environment is archived.');
    const marked = environmentForRequest(environment, id);
    const ctx = this.access.context(caller, marked);
    if (seen.kind === 'SNAPSHOT_RESTORE') {
      await this.authorization.requireStepUpIfProtected(ctx, id, ATTEMPTED);
    }

    const start = await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      await repos.changeRequests.lock(id);
      const record = await repos.changeRequests.get(seen.workspaceId, id);
      if (!record) throw invalidState('This request no longer exists.');
      if (record.status !== 'APPROVED') {
        throw record.status === 'PENDING_REVIEW' || record.status === 'DRAFT'
          ? fail(
              HttpStatus.CONFLICT,
              COLLABORATION_ERROR_CODES.CHANGE_REQUEST_NOT_APPROVED,
              'This request does not have the approvals it needs yet.',
            )
          : invalidState('This request was already applied or closed.');
      }
      const now = new Date();
      if (record.expiresAt && record.expiresAt <= now) {
        await repos.changeRequests.transition(id, ['APPROVED'], 'EXPIRED', { now });
        return { state: 'EXPIRED' as const, record };
      }
      if (record.revision !== input.revision || record.proposalDigest !== input.proposalDigest) {
        throw fail(
          HttpStatus.CONFLICT,
          COLLABORATION_ERROR_CODES.CHANGE_REQUEST_STALE,
          'This request changed since you opened it. Reload it before applying.',
        );
      }
      const permissions = await currentEnvironmentPermissions(
        repos,
        caller.principal.userId,
        scopeOf(record),
      );
      if (
        !canApplyKind(record.kind, { permissions, isProtected: record.environment.isProtected })
      ) {
        return { state: 'FORBIDDEN' as const, record };
      }
      const approvals = await this.requests.countApprovals(repos, record);
      const needed = approvalsNeeded(record);
      if (approvals < needed) {
        // A reviewer lost their standing or the environment asks for more now.
        await repos.changeRequests.transition(id, ['APPROVED'], 'PENDING_REVIEW', {
          now,
          requiredApprovals: needed,
        });
        await this.requests.audit(repos, caller, record, 'change_request.approval_lapsed', {
          revision: record.revision,
          approvals,
          required: needed,
        });
        return { state: 'LAPSED' as const, record };
      }
      await repos.changeRequests.transition(id, ['APPROVED'], 'EXECUTING', { now });
      await this.requests.audit(repos, caller, record, 'change_request.execution_started', {
        revision: record.revision,
        approvals,
      });
      return { state: 'STARTED' as const, record };
    });

    if (start.state === 'EXPIRED') {
      throw fail(
        HttpStatus.CONFLICT,
        COLLABORATION_ERROR_CODES.CHANGE_REQUEST_EXPIRED,
        'This request expired before it was applied.',
      );
    }
    if (start.state === 'FORBIDDEN') throw denied();
    if (start.state === 'LAPSED') {
      throw fail(
        HttpStatus.CONFLICT,
        COLLABORATION_ERROR_CODES.CHANGE_REQUEST_NOT_APPROVED,
        'An approval no longer counts, so this request went back to review.',
      );
    }

    const record = start.record;
    let outcome: Outcome;
    try {
      outcome =
        record.kind === 'SECRET_CHANGE'
          ? await this.applySecrets(caller, ctx, record)
          : await this.applySnapshot(caller, marked, record);
    } catch (error) {
      const failed = this.classify(error);
      const recorded = await this.finish(caller, record, failed);
      // Whoever closed the request recorded it and told people; a lost
      // reply to a commit that went through is the one case nobody announced.
      const stored = recorded ? failed : await this.storedOutcome(record);
      if (stored?.status !== 'APPLIED' && !recorded) return this.requests.get(caller, id);
      outcome = stored ?? failed;
    }
    await this.announce(caller, record, outcome);
    return this.requests.get(caller, id);
  }

  private classify(error: unknown): Outcome {
    const detail = { code: null, message: null, applied: 0, conflicts: [] as string[] };
    if (error instanceof ProposalConflict) {
      return {
        status: 'CONFLICTED',
        detail: {
          ...detail,
          code: COLLABORATION_ERROR_CODES.CHANGE_REQUEST_CONFLICT,
          message:
            'These variables changed since the request was written. Revise it and ask again.',
          conflicts: error.keys.slice(0, 50),
        },
      };
    }
    if (getConstraintViolation(error)?.constraint === KEY_UNIQUE_INDEX) {
      return {
        status: 'CONFLICTED',
        detail: {
          ...detail,
          code: SECRET_ERROR_CODES.SECRET_KEY_TAKEN,
          message: 'A variable with one of these names exists now. Revise the request.',
        },
      };
    }
    if (error instanceof ApiException) {
      return {
        status: CONFLICT_CODES.has(error.code) ? 'CONFLICTED' : 'FAILED',
        detail: { ...detail, code: error.code, message: error.message },
      };
    }
    this.logger.error(`Change request execution failed (${errorLabel(error)})`);
    return {
      status: 'FAILED',
      detail: {
        ...detail,
        code: 'INTERNAL_SERVER_ERROR',
        message: 'The change could not be applied. Nothing was changed.',
      },
    };
  }

  /**
   * Records a run that did not end in APPLIED. Returns whether this call
   * closed the request: false when it had already left EXECUTING, or when
   * the outcome could not be written.
   */
  private async finish(
    caller: ProjectCaller,
    record: ChangeRequestRecord,
    outcome: Outcome,
  ): Promise<boolean> {
    try {
      return await withTransaction(this.database.client, async (tx) => {
        const repos = createRepositories(tx);
        const moved = await repos.changeRequests.transition(
          record.id,
          ['EXECUTING'],
          outcome.status,
          { now: new Date(), outcome: outcome.detail },
        );
        if (!moved) return false;
        await this.requests.audit(
          repos,
          caller,
          record,
          outcome.status === 'CONFLICTED' ? 'change_request.conflicted' : 'change_request.failed',
          {
            revision: record.revision,
            errorCode: outcome.detail.code,
            conflicts: outcome.detail.conflicts.length,
          },
          'FAILURE',
        );
        return true;
      });
    } catch (error) {
      // The sweeper fails requests left in EXECUTING, so this is not lost.
      this.logger.error(`Could not record a change request outcome (${errorLabel(error)})`);
      return false;
    }
  }

  /** What the database holds for a request this run did not close. Null while it is still open. */
  private async storedOutcome(record: ChangeRequestRecord): Promise<Outcome | null> {
    const current = await createRepositories(this.database.client)
      .changeRequests.get(record.workspaceId, record.id)
      .catch(() => null);
    const status = current?.status;
    if (status !== 'APPLIED' && status !== 'CONFLICTED' && status !== 'FAILED') return null;
    const stored = (current?.outcome ?? {}) as Partial<Outcome['detail']>;
    return {
      status,
      detail: {
        code: typeof stored.code === 'string' ? stored.code : null,
        message: typeof stored.message === 'string' ? stored.message : null,
        applied: typeof stored.applied === 'number' ? stored.applied : 0,
        conflicts: Array.isArray(stored.conflicts) ? stored.conflicts.map(String) : [],
      },
    };
  }

  private async announce(
    caller: ProjectCaller,
    record: ChangeRequestRecord,
    outcome: Outcome,
  ): Promise<void> {
    const [type, title] =
      outcome.status === 'APPLIED'
        ? [NOTIFICATION_TYPES.changeApplied, 'A change request was applied']
        : outcome.status === 'CONFLICTED'
          ? [NOTIFICATION_TYPES.changeConflicted, 'A change request needs to be revised']
          : [NOTIFICATION_TYPES.changeFailed, 'A change request could not be applied'];
    await this.notifications.notify({
      scope: record,
      type,
      title,
      body: record.title,
      path: `change-requests/${record.id}`,
      dedupe: `cr:${record.id}:${type}:${String(record.revision)}`,
      users: [
        record.requestedById,
        ...record.approvals.filter((a) => a.revision === record.revision).map((a) => a.reviewerId),
      ],
      exclude: [caller.principal.userId],
    });
  }

  private async prepare(ctx: SecretRequestContext, record: ChangeRequestRecord): Promise<Step[]> {
    const scope = ctx.environment.scope;
    const repos = this.vault.repos;
    const stored = await repos.changeRequests.storedItems(record.id);
    const digest = proposalDigest({
      kind: record.kind,
      environmentId: record.environmentId,
      items: stored.map((item) => ({
        id: item.id,
        operation: item.operation,
        secretId: item.secretId,
        secretKey: item.secretKey,
        secretType: item.secretType,
        description: item.description,
        expectedRevision: item.expectedRevision,
        targetVersionId: item.targetVersionId,
        metadata: item.metadata,
        changeReason: item.changeReason,
        encrypted: item.proposed
          ? {
              ciphertext: item.proposed.ciphertext,
              iv: item.proposed.iv,
              authTag: item.proposed.authTag,
            }
          : null,
      })),
      payload: record.payload,
    });
    if (digest !== record.proposalDigest || stored.length === 0) {
      // What is stored is not what was approved.
      throw new ApiException(
        HttpStatus.INTERNAL_SERVER_ERROR,
        SECRET_ERROR_CODES.SECRET_INTEGRITY_ERROR,
        'The stored proposal failed an integrity check and was not applied.',
      );
    }

    const conflicts: string[] = [];
    const steps: Step[] = [];
    for (const item of stored) {
      if (item.operation === 'CREATE') {
        if (await repos.secrets.isKeyTaken(scope, item.secretKey)) conflicts.push(item.secretKey);
        steps.push({
          item,
          record: null,
          secretId: uuidV7(),
          version: null,
          restoredVersion: null,
        });
        continue;
      }
      const current = item.secretId ? await repos.secrets.get(scope, item.secretId) : null;
      const deleted = Boolean(current?.deletedAt);
      if (
        current?.revision !== item.expectedRevision ||
        deleted !== (item.operation === 'RESTORE')
      ) {
        conflicts.push(item.secretKey);
        continue;
      }
      const renamed = (item.metadata as { key?: unknown } | null)?.key;
      if (
        item.operation === 'METADATA' &&
        typeof renamed === 'string' &&
        renamed !== current.key &&
        (await repos.secrets.isKeyTaken(scope, renamed, current.id))
      ) {
        conflicts.push(item.secretKey);
        continue;
      }
      steps.push({
        item,
        record: current,
        secretId: current.id,
        version: null,
        restoredVersion: null,
      });
    }
    if (conflicts.length > 0) throw new ProposalConflict(conflicts);

    // Every value is decrypted and sealed again before anything is written.
    const keyRows = new Map<string, string>();
    for (const step of steps) {
      const { item } = step;
      const meta = { key: item.secretKey, attempted: ATTEMPTED };
      if (item.operation === 'CREATE' || item.operation === 'UPDATE') {
        if (!item.proposed) throw new ProposalConflict([item.secretKey]);
        const value = await this.vault.open(ctx, item.secretId ?? item.id, item.proposed, meta);
        const type = step.record?.type ?? item.secretType;
        if (type && secretValueProblem(type, value) !== null) {
          throw new ProposalConflict([item.secretKey]);
        }
        step.version = await this.vault.seal(
          ctx,
          step.secretId,
          value,
          ATTEMPTED,
          { origin: item.operation, changeReason: item.changeReason ?? undefined },
          keyRows,
        );
      } else if (item.operation === 'ROLLBACK' && step.record && item.targetVersionId) {
        const target = await repos.secrets.version(scope, step.secretId, item.targetVersionId);
        if (!target || target.versionId === step.record.currentVersionId) {
          throw new ProposalConflict([item.secretKey]);
        }
        const value = await this.vault.open(ctx, step.secretId, target, meta);
        if (secretValueProblem(step.record.type, value) !== null) {
          throw new ProposalConflict([item.secretKey]);
        }
        step.restoredVersion = target.versionNumber;
        step.version = await this.vault.seal(
          ctx,
          step.secretId,
          value,
          ATTEMPTED,
          {
            origin: 'ROLLBACK',
            changeReason: item.changeReason ?? undefined,
            restoredFromVersionId: target.versionId,
          },
          keyRows,
        );
      }
    }
    return steps;
  }

  private async applySecrets(
    caller: ProjectCaller,
    ctx: SecretRequestContext,
    record: ChangeRequestRecord,
  ): Promise<Outcome> {
    const steps = await this.prepare(ctx, record);
    const scope = ctx.environment.scope;
    const userId = caller.principal.userId;
    const changeRequestId = record.id;
    const detail = { code: null, message: null, applied: steps.length, conflicts: [] };
    await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      await this.authorization.recheck(ctx, repos, [], ATTEMPTED);
      await repos.changeRequests.lock(record.id);
      for (const { item, record: current, secretId, version, restoredVersion } of steps) {
        const key = item.secretKey;
        const metadata = (item.metadata ?? {}) as Record<string, unknown>;
        switch (item.operation) {
          case 'CREATE': {
            await repos.secrets.create(
              scope,
              {
                id: secretId,
                key,
                description: item.description,
                type: item.secretType ?? 'SECRET',
                category: typeof metadata.category === 'string' ? metadata.category : null,
                tags: Array.isArray(metadata.tags) ? metadata.tags.map(String) : [],
                isRequired: metadata.isRequired === true,
                inheritable: metadata.inheritable === true,
              },
              version,
              userId,
            );
            await this.vault.audit(repos, ctx, 'secret.created', secretId, {
              key,
              type: item.secretType ?? 'SECRET',
              hasValue: version !== null,
              version: 1,
              changeRequestId,
            });
            break;
          }
          case 'UPDATE':
          case 'ROLLBACK': {
            const result = await repos.secrets.update(
              scope,
              secretId,
              item.expectedRevision ?? 0,
              {},
              version,
              userId,
            );
            if (!result) throw new ProposalConflict([key]);
            await this.vault.audit(
              repos,
              ctx,
              item.operation === 'UPDATE' ? 'secret.value_changed' : 'secret.rolled_back',
              secretId,
              {
                key,
                version: result.versionNumber,
                hasReason: Boolean(item.changeReason),
                ...(item.operation === 'ROLLBACK'
                  ? { restoredVersion, previousVersion: current?.currentVersionNumber ?? null }
                  : {}),
                changeRequestId,
              },
            );
            break;
          }
          case 'DELETE': {
            const done = await repos.secrets.softDelete(
              scope,
              secretId,
              userId,
              item.expectedRevision ?? undefined,
            );
            if (!done) throw new ProposalConflict([key]);
            await this.vault.audit(repos, ctx, 'secret.deleted', secretId, {
              key,
              versions: current?.currentVersionNumber ?? 0,
              changeRequestId,
            });
            break;
          }
          case 'RESTORE': {
            if (!(await repos.secrets.restore(scope, secretId, userId))) {
              throw new ProposalConflict([key]);
            }
            await this.vault.audit(repos, ctx, 'secret.restored', secretId, {
              key,
              changeRequestId,
            });
            break;
          }
          case 'METADATA': {
            const result = await repos.secrets.update(
              scope,
              secretId,
              item.expectedRevision ?? 0,
              metadata,
              null,
              userId,
            );
            if (!result) throw new ProposalConflict([key]);
            await this.vault.audit(repos, ctx, 'secret.updated', secretId, {
              key,
              fields: Object.keys(metadata).sort(),
              ...(typeof metadata.key === 'string' && metadata.key !== key
                ? { renamedFrom: key, renamedTo: metadata.key }
                : {}),
              changeRequestId,
            });
            break;
          }
        }
      }
      const moved = await repos.changeRequests.transition(record.id, ['EXECUTING'], 'APPLIED', {
        now: new Date(),
        appliedById: userId,
        outcome: detail,
      });
      if (!moved) throw invalidState('This request is no longer being applied.');
      await this.requests.audit(repos, caller, record, ATTEMPTED, {
        revision: record.revision,
        items: steps.length,
      });
    });
    return { status: 'APPLIED', detail };
  }

  private async applySnapshot(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    record: ChangeRequestRecord,
  ): Promise<Outcome> {
    const payload = record.payload as {
      snapshotId: string;
      removeAdded: boolean;
      changeReason: string | null;
      expectedState: { id: string; revision: number }[];
    };
    const detail = { code: null, message: null, applied: 0, conflicts: [] as string[] };
    await this.snapshots.restore(
      caller,
      environment,
      payload.snapshotId,
      {
        expectedState: payload.expectedState,
        removeAdded: payload.removeAdded,
        changeReason: payload.changeReason ?? undefined,
      },
      {
        // Holding the row from the first statement keeps the sweeper from
        // failing a request whose restore is about to commit.
        before: async (repos) => {
          await repos.changeRequests.lock(record.id);
          const current = await repos.changeRequests.get(record.workspaceId, record.id);
          if (current?.status !== 'EXECUTING') {
            throw invalidState('This request is no longer being applied.');
          }
        },
        after: async (repos, counts) => {
          detail.applied = counts.updated + counts.undeleted + counts.deleted;
          const moved = await repos.changeRequests.transition(record.id, ['EXECUTING'], 'APPLIED', {
            now: new Date(),
            appliedById: caller.principal.userId,
            outcome: detail,
          });
          if (!moved) throw invalidState('This request is no longer being applied.');
          await this.requests.audit(repos, caller, record, ATTEMPTED, {
            revision: record.revision,
            snapshotId: payload.snapshotId,
            changes: detail.applied,
          });
        },
      },
    );
    return { status: 'APPLIED', detail };
  }
}
