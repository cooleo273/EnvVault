import { HttpStatus, Injectable } from '@nestjs/common';
import {
  type ChangeRequestRecord,
  createRepositories,
  type NewChangeRequestItem,
  type NewSecretVersion,
  type Prisma,
  type Repositories,
  withTransaction,
} from '@envvault/database';
import {
  AUTH_ERROR_CODES,
  type ChangeRequest,
  type ChangeRequestActivity,
  type ChangeRequestList,
  type ChangeRequestStatus,
  type ChangeRequestSummary,
  COLLABORATION_ERROR_CODES,
  type createChangeRequestInputSchema,
  EDITABLE_CHANGE_REQUEST_STATUSES,
  isTerminalChangeRequestStatus,
  type listChangeRequestsQuerySchema,
  NOTIFICATION_TYPES,
  requiredChangeApprovals,
  type reviewChangeRequestInputSchema,
  SECRET_ERROR_CODES,
  type secretChangeItemInputSchema,
  secretValueProblem,
  STRICT_SECRET_TYPES,
  type updateChangeRequestInputSchema,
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
import type { SecretRequestContext } from '../secrets/secret-authorization.service.js';
import {
  conflict,
  invalidField,
  keyTaken,
  notFound,
  SecretVault,
  STALE,
} from '../secrets/secret-vault.service.js';
import {
  canApplyKind,
  canReviewKind,
  environmentForRequest,
  isSelfExecutingKind,
  loadVisibleEnvironments,
  type VisibleEnvironment,
} from './access.js';
import { type DigestItem, proposalDigest, proposalSummary } from './proposal.js';
import { TemporaryAccessService } from './temporary-access.service.js';

type CreateInput = z.output<typeof createChangeRequestInputSchema>;
type UpdateInput = z.output<typeof updateChangeRequestInputSchema>;
type ItemInput = z.output<typeof secretChangeItemInputSchema>;
type ReviewInput = z.output<typeof reviewChangeRequestInputSchema>;
type ListQuery = z.output<typeof listChangeRequestsQuerySchema>;
type SnapshotInput = Extract<CreateInput, { kind: 'SNAPSHOT_RESTORE' }>['snapshot'];

const DAY_MS = 86_400_000;
const ACTIVITY_LIMIT = 200;

export const fail = (status: HttpStatus, code: string, message: string) =>
  new ApiException(status, code, message);

export function forbidden(message = 'You do not have permission to perform this action') {
  return fail(HttpStatus.FORBIDDEN, AUTH_ERROR_CODES.FORBIDDEN, message);
}

export function invalidState(message: string): ApiException {
  return fail(HttpStatus.CONFLICT, COLLABORATION_ERROR_CODES.CHANGE_REQUEST_INVALID_STATE, message);
}

/** A viewer's standing on the environment of a request. */
export interface Viewer {
  userId: string;
  permissions: ReadonlySet<string>;
}

interface Proposal {
  items: NewChangeRequestItem[];
  payload: Prisma.InputJsonObject;
  summary: Prisma.InputJsonObject;
  digest: string;
}

export function scopeOf(record: {
  workspaceId: string;
  projectId: string;
  environmentId: string;
}): { workspaceId: string; projectId: string; environmentId: string } {
  return {
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    environmentId: record.environmentId,
  };
}

function digestItem(item: NewChangeRequestItem): DigestItem {
  return {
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
    encrypted: item.envelope
      ? {
          ciphertext: item.envelope.ciphertext,
          iv: item.envelope.iv,
          authTag: item.envelope.authTag,
        }
      : null,
  };
}

function envelopeOf(version: NewSecretVersion): NonNullable<NewChangeRequestItem['envelope']> {
  return {
    ciphertext: version.ciphertext,
    iv: version.iv,
    authTag: version.authTag,
    encryptedDataKey: version.encryptedDataKey,
    envelopeVersion: version.envelopeVersion,
    encryptionKeyId: version.encryptionKeyId,
    kmsKeyVersion: version.kmsKeyVersion,
  };
}

/** Approvals a request needs now: its own count, raised if the environment asks for more since. */
export function approvalsNeeded(record: ChangeRequestRecord): number {
  if (record.kind === 'ACCESS_GRANT') return 1;
  return Math.max(
    record.requiredApprovals,
    requiredChangeApprovals(record.environment.requiredApprovals),
  );
}

/**
 * Change requests: proposing, revising, reviewing and reading them. Applying
 * an approved one is the executor's job.
 *
 * A request holds names, revisions and encrypted proposals. Nothing here
 * decrypts, and no response or audit event carries a value. Approvals are
 * rows bound to one revision and digest; the count that matters is always
 * taken again from the database, for reviewers who are still eligible.
 */
@Injectable()
export class ChangeRequestsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly vault: SecretVault,
    private readonly access: EnvironmentAccessService,
    private readonly snapshots: SnapshotService,
    private readonly temporaryAccess: TemporaryAccessService,
    private readonly notifications: NotificationsService,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  /* ------------------------------------------------------------- proposals */

  private async secretItems(
    ctx: SecretRequestContext,
    inputs: readonly ItemInput[],
  ): Promise<NewChangeRequestItem[]> {
    const scope = ctx.environment.scope;
    const repos = this.repos;
    const keyRows = new Map<string, string>();
    const touched = new Set<string>();
    const claimedKeys = new Set<string>();
    const items: NewChangeRequestItem[] = [];
    const base = {
      secretId: null,
      secretType: null,
      description: null,
      expectedRevision: null,
      targetVersionId: null,
      metadata: null,
      changeReason: null,
      envelope: null,
    };
    for (const [index, input] of inputs.entries()) {
      const path = `items.${String(index)}`;
      const id = uuidV7();
      if (input.operation === 'CREATE') {
        if (claimedKeys.has(input.key)) {
          throw invalidField(`${path}.key`, 'This name is used twice in this request');
        }
        claimedKeys.add(input.key);
        if (await repos.secrets.isKeyTaken(scope, input.key)) throw keyTaken(input.key);
        // No variable exists yet, so the proposal is bound to its own item id.
        const sealed = await this.vault.seal(
          ctx,
          id,
          input.value,
          'change_request.created',
          { origin: 'CREATE' },
          keyRows,
          id,
        );
        items.push({
          ...base,
          id,
          operation: 'CREATE',
          secretKey: input.key,
          secretType: input.type,
          description: input.description ?? null,
          metadata: {
            category: input.category ?? null,
            tags: input.tags,
            isRequired: input.isRequired,
            inheritable: input.inheritable,
          },
          envelope: envelopeOf(sealed),
        });
        continue;
      }
      if (touched.has(input.secretId)) {
        throw invalidField(
          `${path}.secretId`,
          'This variable already has a change in this request',
        );
      }
      touched.add(input.secretId);
      const record = await repos.secrets.get(scope, input.secretId);
      if (!record) throw notFound();
      const common = { ...base, id, secretId: record.id, secretKey: record.key };
      if (input.operation === 'RESTORE') {
        if (!record.deletedAt) {
          throw fail(
            HttpStatus.CONFLICT,
            SECRET_ERROR_CODES.SECRET_NOT_DELETED,
            `${record.key} is not deleted`,
          );
        }
        items.push({ ...common, operation: 'RESTORE', expectedRevision: record.revision });
        continue;
      }
      if (record.deletedAt)
        throw conflict(`${record.key} was deleted. Propose restoring it first.`);
      if (record.revision !== input.expectedRevision) throw conflict(STALE);
      switch (input.operation) {
        case 'UPDATE': {
          const problem = secretValueProblem(record.type, input.value);
          if (problem) throw invalidField(`${path}.value`, problem);
          const sealed = await this.vault.seal(
            ctx,
            record.id,
            input.value,
            'change_request.created',
            { origin: 'UPDATE' },
            keyRows,
            id,
          );
          items.push({
            ...common,
            operation: 'UPDATE',
            secretType: record.type,
            expectedRevision: input.expectedRevision,
            changeReason: input.changeReason ?? null,
            envelope: envelopeOf(sealed),
          });
          break;
        }
        case 'DELETE':
          items.push({ ...common, operation: 'DELETE', expectedRevision: input.expectedRevision });
          break;
        case 'ROLLBACK': {
          const target = await repos.secrets.version(scope, record.id, input.versionId);
          if (!target) throw notFound();
          if (target.versionId === record.currentVersionId) {
            throw conflict('That version is already the current value.');
          }
          items.push({
            ...common,
            operation: 'ROLLBACK',
            expectedRevision: input.expectedRevision,
            targetVersionId: target.versionId,
            changeReason: input.changeReason ?? null,
          });
          break;
        }
        case 'METADATA': {
          const patch = input.patch;
          const type = patch.type ?? record.type;
          if (
            patch.type !== undefined &&
            patch.type !== record.type &&
            STRICT_SECRET_TYPES.has(patch.type) &&
            record.currentVersionId !== null
          ) {
            throw fail(
              HttpStatus.BAD_REQUEST,
              SECRET_ERROR_CODES.SECRET_VALUE_REQUIRED,
              'A type change that restricts values needs a new value. Propose it as a separate request after changing the value.',
            );
          }
          if (type === 'SECRET' && (patch.inheritable ?? record.inheritable)) {
            throw invalidField(
              `${path}.patch.inheritable`,
              'Secret values are never inherited. Turn inheritance off to use the Secret type.',
            );
          }
          if (patch.key !== undefined && patch.key !== record.key) {
            if (claimedKeys.has(patch.key)) {
              throw invalidField(`${path}.patch.key`, 'This name is used twice in this request');
            }
            claimedKeys.add(patch.key);
            if (await repos.secrets.isKeyTaken(scope, patch.key, record.id)) {
              throw keyTaken(patch.key);
            }
          }
          items.push({
            ...common,
            operation: 'METADATA',
            expectedRevision: input.expectedRevision,
            metadata: { ...patch },
          });
          break;
        }
      }
    }
    return items;
  }

  private async secretProposal(
    ctx: SecretRequestContext,
    inputs: readonly ItemInput[],
  ): Promise<Proposal> {
    const items = await this.secretItems(ctx, inputs);
    const payload = {};
    return {
      items,
      payload,
      summary: proposalSummary(items.map((i) => ({ operation: i.operation, key: i.secretKey }))),
      digest: proposalDigest({
        kind: 'SECRET_CHANGE',
        environmentId: ctx.environment.scope.environmentId,
        items: items.map(digestItem),
        payload,
      }),
    };
  }

  /**
   * The plan is taken now and stored with the request: reviewers approve
   * exactly these actions, and the restore later refuses to run if the
   * environment is no longer in the state the plan was made from.
   */
  private async snapshotProposal(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    changeRequestId: string,
    input: SnapshotInput,
  ): Promise<Proposal> {
    const snapshot = await this.repos.snapshots.get(environment.scope, input.snapshotId);
    if (!snapshot) throw notFound();
    const preview = await this.snapshots.preview(
      caller,
      environmentForRequest(environment, changeRequestId),
      input.snapshotId,
      input.removeAdded,
    );
    if (preview.conflicts.length > 0) {
      throw new ApiException(
        HttpStatus.CONFLICT,
        COLLABORATION_ERROR_CODES.CHANGE_REQUEST_CONFLICT,
        'The snapshot cannot be restored as is. Resolve the conflicts first.',
        {},
        preview.conflicts.map((c) => ({ path: c.key, message: c.reason })),
      );
    }
    const changing = preview.actions.filter((a) => a.action !== 'unchanged');
    const payload = {
      snapshotId: input.snapshotId,
      name: snapshot.description ?? null,
      removeAdded: input.removeAdded,
      changeReason: input.changeReason ?? null,
      expectedState: preview.expectedState,
      actions: changing.map((a) => ({
        secretId: a.secretId,
        action: a.action,
        restoresValue: a.restoresValue,
      })),
    };
    return {
      items: [],
      payload,
      summary: proposalSummary(
        changing.map((a) => ({ operation: a.action.toUpperCase(), key: a.key })),
      ),
      digest: proposalDigest({
        kind: 'SNAPSHOT_RESTORE',
        environmentId: environment.scope.environmentId,
        items: [],
        payload,
      }),
    };
  }

  /* --------------------------------------------------------------- reading */

  private async standing(
    repos: Repositories,
    record: ChangeRequestRecord,
    userId: string,
    cache: Map<string, ReadonlySet<string>>,
  ) {
    const key = `${userId}:${record.environmentId}`;
    let permissions = cache.get(key);
    if (!permissions) {
      permissions = await currentEnvironmentPermissions(repos, userId, scopeOf(record));
      cache.set(key, permissions);
    }
    return { permissions, isProtected: record.environment.isProtected };
  }

  /** Approvals of the current revision by people who may still give them. */
  async countApprovals(
    repos: Repositories,
    record: ChangeRequestRecord,
    cache = new Map<string, ReadonlySet<string>>(),
  ): Promise<number> {
    let count = 0;
    const counted = new Set<string>();
    for (const approval of record.approvals) {
      if (approval.revision !== record.revision || approval.decision !== 'APPROVED') continue;
      if (approval.reviewerId === record.requestedById || counted.has(approval.reviewerId)) {
        continue;
      }
      const standing = await this.standing(repos, record, approval.reviewerId, cache);
      if (!canReviewKind(record.kind, standing)) continue;
      counted.add(approval.reviewerId);
      count += 1;
    }
    return count;
  }

  private async summary(
    repos: Repositories,
    record: ChangeRequestRecord,
    viewer: Viewer,
    cache: Map<string, ReadonlySet<string>>,
  ): Promise<ChangeRequestSummary> {
    const stored = record.summary as {
      counts?: Record<string, number>;
      keys?: string[];
      truncated?: boolean;
    };
    const standing = {
      permissions: viewer.permissions,
      isProtected: record.environment.isProtected,
    };
    const isRequester = record.requestedById === viewer.userId;
    const hasDecided = record.approvals.some(
      (a) => a.reviewerId === viewer.userId && a.revision === record.revision,
    );
    return {
      id: record.id,
      kind: record.kind,
      status: record.status,
      title: record.title,
      description: record.description,
      revision: record.revision,
      proposalDigest: record.proposalDigest ?? '0'.repeat(64),
      workspaceId: record.workspaceId,
      project: { id: record.environment.project.id, name: record.environment.project.name },
      environment: {
        id: record.environment.id,
        name: record.environment.name,
        isProtected: record.environment.isProtected,
      },
      requestedBy: record.requestedBy,
      requiredApprovals: approvalsNeeded(record),
      approvals: await this.countApprovals(repos, record, cache),
      summary: {
        counts: stored.counts ?? {},
        keys: stored.keys ?? [],
        truncated: stored.truncated === true,
      },
      commentCount: record._count.comments,
      expiresAt: record.expiresAt?.toISOString() ?? null,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
      submittedAt: record.submittedAt?.toISOString() ?? null,
      appliedAt: record.appliedAt?.toISOString() ?? null,
      closedAt: record.closedAt?.toISOString() ?? null,
      viewer: {
        isRequester,
        isAssigned: record.reviewers.some((r) => r.reviewerId === viewer.userId),
        hasDecided,
        canReview:
          record.status === 'PENDING_REVIEW' &&
          !isRequester &&
          !hasDecided &&
          canReviewKind(record.kind, standing),
        canApply:
          record.status === 'APPROVED' &&
          !isSelfExecutingKind(record.kind) &&
          canApplyKind(record.kind, standing),
        canCancel:
          !isTerminalChangeRequestStatus(record.status) &&
          record.status !== 'EXECUTING' &&
          (isRequester || viewer.permissions.has('environment:protect')),
        canEdit:
          isRequester &&
          !isSelfExecutingKind(record.kind) &&
          EDITABLE_CHANGE_REQUEST_STATUSES.has(record.status),
      },
    };
  }

  /** Summaries for a list. `viewerOf` gives the caller's permissions per environment. */
  async summaries(
    records: readonly ChangeRequestRecord[],
    userId: string,
    viewerOf: (record: ChangeRequestRecord) => ReadonlySet<string>,
  ): Promise<ChangeRequestSummary[]> {
    const repos = this.repos;
    const cache = new Map<string, ReadonlySet<string>>();
    const items: ChangeRequestSummary[] = [];
    for (const record of records) {
      items.push(
        await this.summary(repos, record, { userId, permissions: viewerOf(record) }, cache),
      );
    }
    return items;
  }

  private async detail(record: ChangeRequestRecord, viewer: Viewer): Promise<ChangeRequest> {
    const repos = this.repos;
    const cache = new Map<string, ReadonlySet<string>>();
    const summary = await this.summary(repos, record, viewer, cache);
    const versions = await repos.changeRequests.versionNumbers(
      record.items.flatMap((i) => (i.targetVersionId ? [i.targetVersionId] : [])),
    );
    const payload = record.payload as Record<string, unknown>;
    const outcome = record.outcome as {
      code?: string;
      message?: string;
      applied?: number;
      conflicts?: string[];
    } | null;
    let access: ChangeRequest['access'] = null;
    if (record.kind === 'ACCESS_GRANT' && typeof payload.userId === 'string') {
      const [user] = await repos.changeRequestComments.users([payload.userId]);
      if (user) {
        access = {
          user,
          role: {
            key: String(payload.roleKey),
            name: String(payload.roleName),
            permissions: Array.isArray(payload.permissions) ? payload.permissions.map(String) : [],
          },
          durationMinutes: Number(payload.durationMinutes),
          reason: String(payload.reason),
        };
      }
    }
    const reviewers: ChangeRequest['reviewers'] = [];
    for (const assigned of record.reviewers) {
      const standing = await this.standing(repos, record, assigned.reviewerId, cache);
      reviewers.push({
        user: assigned.reviewer,
        assignedAt: assigned.createdAt.toISOString(),
        decision:
          record.approvals.find(
            (a) => a.reviewerId === assigned.reviewerId && a.revision === record.revision,
          )?.decision ?? null,
        eligible: canReviewKind(record.kind, standing),
      });
    }
    return {
      ...summary,
      items: record.items.map((item) => {
        const metadata = (item.metadata ?? {}) as Record<string, unknown>;
        return {
          id: item.id,
          operation: item.operation,
          key: item.secretKey,
          secretId: item.secretId,
          type: item.secretType,
          changesValue: ['CREATE', 'UPDATE', 'ROLLBACK'].includes(item.operation),
          expectedRevision: item.expectedRevision,
          targetVersion: item.targetVersionId ? (versions.get(item.targetVersionId) ?? null) : null,
          metadataFields: item.operation === 'METADATA' ? Object.keys(metadata).sort() : [],
          renamedTo:
            item.operation === 'METADATA' && typeof metadata.key === 'string' ? metadata.key : null,
        };
      }),
      snapshot:
        record.kind === 'SNAPSHOT_RESTORE' && typeof payload.snapshotId === 'string'
          ? {
              snapshotId: payload.snapshotId,
              name: typeof payload.name === 'string' ? payload.name : null,
              removeAdded: payload.removeAdded === true,
            }
          : null,
      access,
      rotation:
        record.kind === 'SECRET_ROTATION' && typeof payload.rotationId === 'string'
          ? { rotationId: payload.rotationId }
          : null,
      reviewers,
      decisions: record.approvals.map((a) => ({
        id: a.id,
        reviewer: a.reviewer,
        decision: a.decision,
        comment: a.comment,
        revision: a.revision,
        current: a.revision === record.revision,
        createdAt: a.createdAt.toISOString(),
      })),
      appliedBy: record.appliedBy,
      outcome: outcome
        ? {
            code: outcome.code ?? null,
            message: outcome.message ?? null,
            applied: outcome.applied ?? null,
            conflicts: outcome.conflicts ?? [],
          }
        : null,
    };
  }

  /**
   * The request and the caller's environment, or 404 when either is hidden
   * from them. Drafts exist only for their author.
   */
  async load(
    caller: ProjectCaller,
    id: string,
  ): Promise<{ record: ChangeRequestRecord; environment: AuthorizedEnvironment }> {
    const record = await this.repos.changeRequests.getInProject(caller.project.scope, id);
    if (!record) throw notFound();
    const environment = await this.access.environment(caller, record.environmentId);
    if (!environment) throw notFound();
    if (record.status === 'DRAFT' && record.requestedById !== caller.principal.userId) {
      throw notFound();
    }
    return { record, environment };
  }

  async get(caller: ProjectCaller, id: string): Promise<ChangeRequest> {
    const { record, environment } = await this.load(caller, id);
    return this.detail(record, {
      userId: caller.principal.userId,
      permissions: environment.permissions,
    });
  }

  async list(caller: ProjectCaller, query: ListQuery): Promise<ChangeRequestList> {
    const repos = this.repos;
    const visible = new Map(
      [...(await loadVisibleEnvironments(repos, caller.membership))].filter(
        ([, e]) => e.projectId === caller.project.scope.projectId,
      ),
    );
    const ids = (test: (e: VisibleEnvironment) => boolean) =>
      [...visible].filter(([, e]) => test(e)).map(([id]) => id);
    const { items, total } = await repos.changeRequests.list({
      workspaceId: caller.project.scope.workspaceId,
      projectId: caller.project.scope.projectId,
      userId: caller.principal.userId,
      view: query.view,
      visibleEnvironmentIds: [...visible.keys()],
      reviewEnvironmentIds: ids((e) => canReviewKind('SECRET_CHANGE', e)),
      grantEnvironmentIds: ids((e) => canReviewKind('ACCESS_GRANT', e)),
      environmentId: query.environmentId,
      q: query.q,
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    });
    return {
      items: await this.summaries(
        items,
        caller.principal.userId,
        (record) => visible.get(record.environmentId)?.permissions ?? new Set(),
      ),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  async activity(caller: ProjectCaller, id: string): Promise<ChangeRequestActivity> {
    const { record } = await this.load(caller, id);
    const rows = await this.repos.changeRequests.activity(
      record.workspaceId,
      record.id,
      ACTIVITY_LIMIT,
    );
    return {
      items: rows.map((row) => ({
        id: row.id,
        action: row.action,
        outcome: row.outcome,
        actor: row.actor,
        occurredAt: row.occurredAt.toISOString(),
        detail: Object.fromEntries(
          Object.entries((row.metadata ?? {}) as Record<string, unknown>).filter(
            (entry): entry is [string, string | number | boolean] =>
              ['string', 'number', 'boolean'].includes(typeof entry[1]),
          ),
        ),
      })),
    };
  }

  /** People who could review a request of this kind on this environment. */
  async reviewerOptions(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    kind: ChangeRequestRecord['kind'],
  ): Promise<{ items: { id: string; email: string; displayName: string | null }[] }> {
    const repos = this.repos;
    const [members, inherited] = await Promise.all([
      repos.projectMembers.list(caller.project.scope),
      repos.projectMembers.listInherited(caller.project.scope),
    ]);
    const people = new Map([...members, ...inherited].map((m) => [m.user.id, m.user]));
    people.delete(caller.principal.userId);
    const items = [];
    for (const user of [...people.values()].slice(0, 100)) {
      const permissions = await currentEnvironmentPermissions(repos, user.id, environment.scope);
      if (canReviewKind(kind, { permissions, isProtected: environment.isProtected })) {
        items.push(user);
      }
    }
    return { items };
  }

  /* --------------------------------------------------------------- writing */

  async audit(
    repos: Repositories,
    caller: { principal: { userId: string }; requestId: string | null },
    record: { id: string; workspaceId: string; projectId: string; environmentId: string },
    action: string,
    metadata: Prisma.InputJsonObject = {},
    outcome: 'SUCCESS' | 'FAILURE' | 'DENIED' = 'SUCCESS',
  ): Promise<void> {
    await repos.audit.append({
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      environmentId: record.environmentId,
      actorUserId: caller.principal.userId,
      action,
      outcome,
      resourceType: 'change_request',
      resourceId: record.id,
      requestId: caller.requestId,
      metadata,
    });
  }

  private async eligibleReviewers(
    environment: { scope: AuthorizedEnvironment['scope']; isProtected: boolean },
    kind: ChangeRequestRecord['kind'],
    requesterId: string,
    reviewerIds: readonly string[],
  ): Promise<void> {
    const repos = this.repos;
    for (const reviewerId of reviewerIds) {
      const permissions =
        reviewerId === requesterId
          ? new Set<string>()
          : await currentEnvironmentPermissions(repos, reviewerId, environment.scope);
      if (!canReviewKind(kind, { permissions, isProtected: environment.isProtected })) {
        throw fail(
          HttpStatus.UNPROCESSABLE_ENTITY,
          COLLABORATION_ERROR_CODES.REVIEWER_NOT_ELIGIBLE,
          'Choose reviewers who can review changes in this environment. You cannot review your own request.',
        );
      }
    }
  }

  private notifyReviewers(
    record: { id: string; workspaceId: string; projectId: string; environmentId: string },
    kind: ChangeRequestRecord['kind'],
    title: string,
    revision: number,
    assigned: readonly string[],
    requesterId: string,
  ): Promise<unknown> {
    const scope = { workspaceId: record.workspaceId, projectId: record.projectId };
    const path = `change-requests/${record.id}`;
    return Promise.all([
      this.notifications.notify({
        scope,
        type: NOTIFICATION_TYPES.reviewAssigned,
        title: 'You were asked to review a change request',
        body: title,
        path,
        dedupe: `cr:${record.id}:assigned:${String(revision)}`,
        users: assigned,
      }),
      // With nobody named, everyone who could review hears about it once.
      assigned.length > 0
        ? Promise.resolve()
        : this.notifications.notify({
            scope,
            type: NOTIFICATION_TYPES.reviewRequested,
            title: 'A change request is waiting for review',
            body: title,
            path,
            dedupe: `cr:${record.id}:review:${String(revision)}`,
            audience: {
              permission:
                kind === 'ACCESS_GRANT' ? 'access_policy:manage' : 'change_request:review',
              environmentId: record.environmentId,
            },
            exclude: [requesterId],
          }),
    ]);
  }

  async create(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    input: CreateInput,
  ): Promise<ChangeRequest> {
    if (!environment.permissions.has('secret:list')) throw forbidden();
    const ctx = this.access.context(caller, environment);
    const id = uuidV7();
    const scope = environment.scope;
    await this.eligibleReviewers(
      environment,
      input.kind,
      caller.principal.userId,
      input.reviewerIds,
    );
    const proposal =
      input.kind === 'SECRET_CHANGE'
        ? await this.secretProposal(ctx, input.items)
        : await this.snapshotProposal(caller, environment, id, input.snapshot);
    const now = new Date();
    const record = { id, ...scope };
    await this.vault.write(null, () =>
      withTransaction(this.database.client, async (tx) => {
        const repos = createRepositories(tx);
        await repos.changeRequests.create(
          scope,
          {
            id,
            kind: input.kind,
            status: input.submit ? 'PENDING_REVIEW' : 'DRAFT',
            title: input.title,
            description: input.description ?? null,
            proposalDigest: proposal.digest,
            summary: proposal.summary,
            payload: proposal.payload,
            requiredApprovals: requiredChangeApprovals(environment.requiredApprovals),
            requestedById: caller.principal.userId,
            submittedAt: input.submit ? now : null,
            expiresAt: new Date(now.getTime() + input.expiresInDays * DAY_MS),
          },
          proposal.items,
          input.reviewerIds,
        );
        await this.audit(repos, caller, record, 'change_request.created', {
          kind: input.kind,
          revision: 1,
          items: proposal.items.length,
          submitted: input.submit,
        });
      }),
    );
    if (input.submit) {
      await this.notifyReviewers(
        record,
        input.kind,
        input.title,
        1,
        input.reviewerIds,
        caller.principal.userId,
      );
    }
    return this.get(caller, id);
  }

  private requireRequester(caller: ProjectCaller, record: ChangeRequestRecord): void {
    if (record.requestedById !== caller.principal.userId) {
      throw forbidden('Only the person who opened this request can change it.');
    }
  }

  /**
   * Changes the text, or replaces the proposal with a new revision. A new
   * revision supersedes every approval given so far (they name the old
   * revision and digest) and sends an approved or conflicted request back to
   * review.
   */
  async update(caller: ProjectCaller, id: string, input: UpdateInput): Promise<ChangeRequest> {
    const { record, environment } = await this.load(caller, id);
    this.requireRequester(caller, record);
    if (isSelfExecutingKind(record.kind) || !EDITABLE_CHANGE_REQUEST_STATUSES.has(record.status)) {
      throw fail(
        HttpStatus.CONFLICT,
        COLLABORATION_ERROR_CODES.CHANGE_REQUEST_NOT_EDITABLE,
        'This request can no longer be changed.',
      );
    }
    const replaces = input.items !== undefined || input.snapshot !== undefined;
    let proposal: Proposal | null = null;
    if (replaces) {
      if (!environment.permissions.has('change_request:create')) throw forbidden();
      if (environment.archived) throw invalidState('This environment is archived.');
      if (record.kind === 'SECRET_CHANGE' && input.items && !input.snapshot) {
        proposal = await this.secretProposal(this.access.context(caller, environment), input.items);
      } else if (record.kind === 'SNAPSHOT_RESTORE' && input.snapshot && !input.items) {
        proposal = await this.snapshotProposal(caller, environment, record.id, input.snapshot);
      } else {
        throw invalidField(
          input.items ? 'items' : 'snapshot',
          'This does not fit the kind of this request',
        );
      }
    }
    const revised = proposal;
    const revision = record.revision + 1;
    const reopened = await this.vault.write(null, () =>
      withTransaction(this.database.client, async (tx) => {
        const repos = createRepositories(tx);
        await repos.changeRequests.lock(record.id);
        const current = await repos.changeRequests.get(record.workspaceId, record.id);
        if (
          current?.revision !== record.revision ||
          !EDITABLE_CHANGE_REQUEST_STATUSES.has(current.status)
        ) {
          throw fail(
            HttpStatus.CONFLICT,
            COLLABORATION_ERROR_CODES.CHANGE_REQUEST_NOT_EDITABLE,
            'This request changed while you were editing it. Reload it and try again.',
          );
        }
        if (!revised) {
          await repos.changeRequests.updateText(record.id, input);
          await this.audit(repos, caller, record, 'change_request.updated', {
            fields: Object.keys(input).sort(),
          });
          return false;
        }
        await repos.changeRequests.revise(record, record.id, {
          title: input.title,
          description: input.description,
          revision,
          proposalDigest: revised.digest,
          summary: revised.summary,
          payload: revised.payload,
          items: record.kind === 'SECRET_CHANGE' ? revised.items : null,
        });
        const back = current.status === 'APPROVED' || current.status === 'CONFLICTED';
        if (back) {
          await repos.changeRequests.transition(record.id, [current.status], 'PENDING_REVIEW', {
            now: new Date(),
          });
        }
        await this.audit(repos, caller, record, 'change_request.revised', {
          revision,
          items: revised.items.length,
          supersededApprovals: current.approvals.filter((a) => a.revision === current.revision)
            .length,
        });
        return current.status !== 'DRAFT';
      }),
    );
    if (reopened) {
      await this.notifyReviewers(
        record,
        record.kind,
        input.title ?? record.title,
        revision,
        record.reviewers.map((r) => r.reviewerId),
        record.requestedById,
      );
    }
    return this.get(caller, id);
  }

  private async move(
    caller: ProjectCaller,
    record: ChangeRequestRecord,
    from: readonly ChangeRequestStatus[],
    to: ChangeRequestStatus,
    action: string,
  ): Promise<void> {
    await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      if (!(await repos.changeRequests.transition(record.id, from, to, { now: new Date() }))) {
        throw invalidState('This request is no longer in a state that allows this.');
      }
      await this.audit(repos, caller, record, action, { revision: record.revision });
    });
  }

  async submit(caller: ProjectCaller, id: string): Promise<ChangeRequest> {
    const { record } = await this.load(caller, id);
    this.requireRequester(caller, record);
    await this.move(caller, record, ['DRAFT'], 'PENDING_REVIEW', 'change_request.submitted');
    await this.notifyReviewers(
      record,
      record.kind,
      record.title,
      record.revision,
      record.reviewers.map((r) => r.reviewerId),
      record.requestedById,
    );
    return this.get(caller, id);
  }

  async cancel(caller: ProjectCaller, id: string): Promise<ChangeRequest> {
    const { record, environment } = await this.load(caller, id);
    if (
      record.requestedById !== caller.principal.userId &&
      !environment.permissions.has('environment:protect')
    ) {
      throw forbidden();
    }
    await this.move(
      caller,
      record,
      ['DRAFT', 'PENDING_REVIEW', 'APPROVED', 'CONFLICTED'],
      'CANCELLED',
      'change_request.cancelled',
    );
    if (record.kind === 'SECRET_ROTATION') await this.closeRotation(this.repos, record, new Date());
    return this.get(caller, id);
  }

  async setReviewers(
    caller: ProjectCaller,
    id: string,
    reviewerIds: string[],
  ): Promise<ChangeRequest> {
    const { record, environment } = await this.load(caller, id);
    this.requireRequester(caller, record);
    if (isTerminalChangeRequestStatus(record.status) || record.status === 'EXECUTING') {
      throw invalidState('Reviewers of a finished request cannot be changed.');
    }
    await this.eligibleReviewers(environment, record.kind, record.requestedById, reviewerIds);
    const added = await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      const fresh = await repos.changeRequests.setReviewers(
        record.workspaceId,
        record.id,
        reviewerIds,
        caller.principal.userId,
      );
      await this.audit(repos, caller, record, 'change_request.reviewers_changed', {
        reviewers: reviewerIds.length,
        added: fresh.length,
      });
      return fresh;
    });
    if (record.status === 'PENDING_REVIEW' && added.length > 0) {
      await this.notifications.notify({
        scope: record,
        type: NOTIFICATION_TYPES.reviewAssigned,
        title: 'You were asked to review a change request',
        body: record.title,
        path: `change-requests/${record.id}`,
        dedupe: `cr:${record.id}:assigned:${String(record.revision)}`,
        users: added,
      });
    }
    return this.get(caller, id);
  }

  /**
   * Hands an approved rotation to its worker, inside the approving
   * transaction: the rotation leaves AWAITING_APPROVAL and the request closes
   * as APPLIED, naming it. Returns false when the rotation is gone or was
   * cancelled meanwhile; the request then closes as FAILED. The worker reads
   * this request again before it does anything.
   */
  private async releaseRotation(
    repos: Repositories,
    approver: ProjectCaller,
    record: ChangeRequestRecord,
    now: Date,
  ): Promise<boolean> {
    const payload = record.payload as { rotationId?: unknown };
    const rotationId = typeof payload.rotationId === 'string' ? payload.rotationId : null;
    await repos.changeRequests.transition(record.id, ['APPROVED'], 'EXECUTING', { now });
    const released =
      rotationId !== null && (await repos.rotations.approvalReleased(rotationId, now));
    await repos.changeRequests.transition(
      record.id,
      ['EXECUTING'],
      released ? 'APPLIED' : 'FAILED',
      {
        now,
        appliedById: approver.principal.userId,
        outcome: released
          ? { rotationId }
          : { code: 'ROTATION_NOT_AUTHORIZED', message: 'The rotation was cancelled or removed' },
      },
    );
    await this.audit(
      repos,
      approver,
      record,
      released ? 'rotation.approved' : 'change_request.failed',
      { rotationId },
      released ? 'SUCCESS' : 'FAILURE',
    );
    return released;
  }

  /** A rotation whose request was rejected or withdrawn stops waiting. */
  private async closeRotation(
    repos: Repositories,
    record: ChangeRequestRecord,
    now: Date,
  ): Promise<void> {
    const rotationId = (record.payload as { rotationId?: unknown }).rotationId;
    if (typeof rotationId !== 'string') return;
    await repos.rotations.cancel(rotationId, {
      now,
      errorCode: 'ROTATION_APPROVAL_MISSING',
      errorMessage: 'The approval request was closed without an approval',
    });
  }

  /**
   * Records one decision. Everything that makes it valid is checked inside
   * the transaction that writes it, on the locked request: its state, the
   * revision and digest the reviewer saw, that they are not its author, have
   * not decided this revision already, and may review here right now.
   */
  async decide(
    caller: ProjectCaller,
    id: string,
    decision: 'APPROVED' | 'REJECTED',
    input: ReviewInput,
  ): Promise<ChangeRequest> {
    const loaded = await this.load(caller, id);
    const userId = caller.principal.userId;
    const outcome = await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      await repos.changeRequests.lock(id);
      const record = await repos.changeRequests.get(loaded.record.workspaceId, id);
      if (!record) throw notFound();
      if (record.status !== 'PENDING_REVIEW') {
        throw invalidState('This request is not waiting for review.');
      }
      if (record.expiresAt && record.expiresAt <= new Date()) {
        await repos.changeRequests.transition(id, ['PENDING_REVIEW'], 'EXPIRED', {
          now: new Date(),
        });
        return { status: 'EXPIRED' as const, record };
      }
      if (record.requestedById === userId) {
        await this.audit(
          repos,
          caller,
          record,
          'change_request.review_denied',
          {
            reason: 'self_review',
          },
          'DENIED',
        );
        return { status: 'SELF' as const, record };
      }
      if (record.revision !== input.revision || record.proposalDigest !== input.proposalDigest) {
        throw fail(
          HttpStatus.CONFLICT,
          COLLABORATION_ERROR_CODES.CHANGE_REQUEST_STALE,
          'This request changed since you opened it. Review the current revision.',
        );
      }
      if (record.approvals.some((a) => a.reviewerId === userId && a.revision === record.revision)) {
        throw fail(
          HttpStatus.CONFLICT,
          COLLABORATION_ERROR_CODES.CHANGE_REQUEST_ALREADY_REVIEWED,
          'You already reviewed this revision.',
        );
      }
      const permissions = await currentEnvironmentPermissions(repos, userId, scopeOf(record));
      if (
        !canReviewKind(record.kind, {
          permissions,
          isProtected: record.environment.isProtected,
        })
      ) {
        await this.audit(
          repos,
          caller,
          record,
          'change_request.review_denied',
          {
            reason: 'not_eligible',
          },
          'DENIED',
        );
        return { status: 'FORBIDDEN' as const, record };
      }
      await repos.changeRequests.addDecision({
        workspaceId: record.workspaceId,
        changeRequestId: id,
        reviewerId: userId,
        decision,
        comment: input.comment ?? null,
        revision: record.revision,
        proposalDigest: record.proposalDigest,
      });
      const now = new Date();
      if (decision === 'REJECTED') {
        await repos.changeRequests.transition(id, ['PENDING_REVIEW'], 'REJECTED', { now });
        if (record.kind === 'SECRET_ROTATION') await this.closeRotation(repos, record, now);
        await this.audit(repos, caller, record, 'change_request.rejected', {
          revision: record.revision,
        });
        return { status: 'REJECTED' as const, record };
      }
      const decided = await repos.changeRequests.get(record.workspaceId, id);
      if (!decided) throw notFound();
      const approvals = await this.countApprovals(repos, decided);
      const needed = approvalsNeeded(decided);
      await this.audit(repos, caller, record, 'change_request.approved', {
        revision: record.revision,
        approvals,
        required: needed,
      });
      if (approvals < needed) return { status: 'COUNTED' as const, record };
      await repos.changeRequests.transition(id, ['PENDING_REVIEW'], 'APPROVED', {
        now,
        requiredApprovals: needed,
      });
      if (record.kind === 'SECRET_ROTATION') {
        const released = await this.releaseRotation(repos, caller, decided, now);
        return { status: released ? ('RELEASED' as const) : ('FAILED' as const), record };
      }
      if (record.kind !== 'ACCESS_GRANT') return { status: 'APPROVED' as const, record };
      // An access request has nothing left to decide once it is approved.
      const granted = await this.temporaryAccess.execute(repos, caller, decided, now);
      return { status: granted ? ('APPLIED' as const) : ('FAILED' as const), record };
    });
    const record = outcome.record;
    const event = (
      type: (typeof NOTIFICATION_TYPES)[keyof typeof NOTIFICATION_TYPES],
      title: string,
    ) =>
      this.notifications.notify({
        scope: record,
        type,
        title,
        body: record.title,
        path: `change-requests/${record.id}`,
        dedupe: `cr:${record.id}:${type}:${String(record.revision)}`,
        users: [record.requestedById],
      });
    switch (outcome.status) {
      case 'EXPIRED':
        throw fail(
          HttpStatus.CONFLICT,
          COLLABORATION_ERROR_CODES.CHANGE_REQUEST_EXPIRED,
          'This request expired before it was decided.',
        );
      case 'SELF':
        throw fail(
          HttpStatus.FORBIDDEN,
          COLLABORATION_ERROR_CODES.CHANGE_REQUEST_SELF_REVIEW,
          'You cannot review your own request.',
        );
      case 'FORBIDDEN':
        throw forbidden('You cannot review requests in this environment.');
      case 'REJECTED':
        await event(NOTIFICATION_TYPES.changeRejected, 'Your change request was rejected');
        break;
      case 'APPROVED':
        await event(NOTIFICATION_TYPES.changeApproved, 'Your change request was approved');
        break;
      case 'APPLIED':
        await event(NOTIFICATION_TYPES.changeApproved, 'Your access request was approved');
        break;
      case 'RELEASED':
        await event(
          NOTIFICATION_TYPES.changeApproved,
          'Your rotation was approved and is starting',
        );
        break;
      case 'FAILED':
        await event(
          NOTIFICATION_TYPES.changeFailed,
          record.kind === 'SECRET_ROTATION'
            ? 'Your rotation was approved but could no longer start'
            : 'Your access request could not be granted',
        );
        break;
      case 'COUNTED':
        break;
    }
    return this.get(caller, id);
  }
}
