import type { DbClient } from '../client.js';
import { Prisma } from '../generated/prisma/client.js';
import type {
  ApprovalDecision,
  ChangeRequestKind,
  ChangeRequestStatus,
  SecretChangeOperation,
  SecretShareMode,
  SecretType,
  TemporaryAccessStatus,
} from '../generated/prisma/enums.js';
import type { EnvironmentScope, ProjectScope } from '../scope.js';
import {
  storedVersionSelect,
  toStoredVersion,
  type StoredSecretVersion,
} from './secret.repository.js';

const userRef = { select: { id: true, email: true, displayName: true } } as const;
const environmentRef = {
  select: {
    id: true,
    name: true,
    isProtected: true,
    requiredApprovals: true,
    status: true,
    deletedAt: true,
    project: { select: { id: true, name: true, status: true } },
  },
} as const;

/** Every item column except the encrypted ones. */
const itemSelect = {
  id: true,
  operation: true,
  secretId: true,
  secretKey: true,
  secretType: true,
  description: true,
  expectedRevision: true,
  targetVersionId: true,
  metadata: true,
  changeReason: true,
} as const;

const requestSelect = {
  id: true,
  workspaceId: true,
  projectId: true,
  environmentId: true,
  kind: true,
  status: true,
  title: true,
  description: true,
  revision: true,
  proposalDigest: true,
  summary: true,
  payload: true,
  outcome: true,
  requiredApprovals: true,
  requestedById: true,
  appliedAt: true,
  submittedAt: true,
  executionStartedAt: true,
  closedAt: true,
  expiresAt: true,
  executeAfter: true,
  createdAt: true,
  updatedAt: true,
  requestedBy: userRef,
  appliedBy: userRef,
  environment: environmentRef,
  items: { select: itemSelect, orderBy: { secretKey: 'asc' as const } },
  approvals: {
    select: {
      id: true,
      reviewerId: true,
      decision: true,
      comment: true,
      revision: true,
      createdAt: true,
      reviewer: userRef,
    },
    orderBy: { createdAt: 'asc' as const },
  },
  reviewers: {
    select: { reviewerId: true, createdAt: true, reviewer: userRef },
    orderBy: { createdAt: 'asc' as const },
  },
  _count: { select: { comments: { where: { deletedAt: null } } } },
} as const;

type ChangeRequestRow = Prisma.ChangeRequestGetPayload<{ select: typeof requestSelect }>;
type RequestCommon = Omit<ChangeRequestRow, 'kind' | 'projectId' | 'environmentId' | 'environment'>;

/** The kind of a request that belongs to a workspace and has no project or environment. */
export const WORKSPACE_REQUEST_KIND = 'WORKSPACE_KEY_CHANGE';

/** A request about one environment: every kind except the workspace one. */
export type ChangeRequestRecord = RequestCommon & {
  kind: Exclude<ChangeRequestRow['kind'], typeof WORKSPACE_REQUEST_KIND>;
  projectId: string;
  environmentId: string;
  environment: NonNullable<ChangeRequestRow['environment']>;
};

/** A request about the workspace itself. */
export type WorkspaceChangeRequestRecord = RequestCommon & {
  kind: typeof WORKSPACE_REQUEST_KIND;
  projectId: null;
  environmentId: null;
  environment: null;
};

export type AnyChangeRequestRecord = ChangeRequestRecord | WorkspaceChangeRequestRecord;

/**
 * The one place a stored row becomes one of the two shapes. The database
 * allows a missing project and environment only for the workspace kind; a row
 * that disagrees is a fault here, never a value handed on.
 */
function toRecord(row: ChangeRequestRow): AnyChangeRequestRecord {
  const { kind, projectId, environmentId, environment, ...common } = row;
  if (kind === WORKSPACE_REQUEST_KIND) {
    if (projectId !== null || environmentId !== null) {
      throw new Error('A workspace change request names a project or an environment');
    }
    return { ...common, kind, projectId: null, environmentId: null, environment: null };
  }
  if (projectId === null || environmentId === null || environment === null) {
    throw new Error('A change request has no project or environment');
  }
  return { ...common, kind, projectId, environmentId, environment };
}

function toEnvironmentRecord(row: ChangeRequestRow | null): ChangeRequestRecord | null {
  if (!row) return null;
  const record = toRecord(row);
  return record.kind === WORKSPACE_REQUEST_KIND ? null : record;
}

const NOT_WORKSPACE = { kind: { not: WORKSPACE_REQUEST_KIND } } as const;
export type ChangeRequestItemRecord = ChangeRequestRecord['items'][number];

/** A proposed value, encrypted like a secret version. Null for items without one. */
export interface ProposedEnvelope {
  ciphertext: Uint8Array;
  iv: Uint8Array;
  authTag: Uint8Array;
  encryptedDataKey: Uint8Array;
  envelopeVersion: number;
  encryptionKeyId: string;
  kmsKeyVersion: string;
}

export interface NewChangeRequestItem {
  id: string;
  operation: SecretChangeOperation;
  secretId: string | null;
  secretKey: string;
  secretType: SecretType | null;
  description: string | null;
  expectedRevision: number | null;
  targetVersionId: string | null;
  metadata: Prisma.InputJsonObject | null;
  changeReason: string | null;
  envelope: ProposedEnvelope | null;
}

export interface NewChangeRequest {
  id: string;
  kind: ChangeRequestKind;
  status: ChangeRequestStatus;
  title: string;
  description: string | null;
  proposalDigest: string;
  summary: Prisma.InputJsonObject;
  payload: Prisma.InputJsonObject;
  requiredApprovals: number;
  requestedById: string;
  submittedAt: Date | null;
  expiresAt: Date;
}

/** An item as stored, with the encrypted proposal when it has one. */
export interface StoredChangeRequestItem extends ChangeRequestItemRecord {
  proposed: StoredSecretVersion | null;
}

export type ChangeRequestViewFilter =
  'pending_review' | 'requested' | 'approved' | 'rejected' | 'expired' | 'completed' | 'all';

export interface ChangeRequestListFilter {
  workspaceId: string;
  userId: string;
  view: ChangeRequestViewFilter;
  /** Environments the caller can see at all. */
  visibleEnvironmentIds: string[];
  /** Environments where the caller may review secret changes and restores. */
  reviewEnvironmentIds: string[];
  /** Environments where the caller may decide access requests. */
  grantEnvironmentIds: string[];
  projectId?: string | undefined;
  environmentId?: string | undefined;
  q?: string | undefined;
  skip: number;
  take: number;
}

function itemData(workspaceId: string, changeRequestId: string, item: NewChangeRequestItem) {
  return {
    id: item.id,
    workspaceId,
    changeRequestId,
    operation: item.operation,
    secretId: item.secretId,
    secretKey: item.secretKey,
    secretType: item.secretType,
    description: item.description,
    expectedRevision: item.expectedRevision,
    targetVersionId: item.targetVersionId,
    metadata: item.metadata ?? Prisma.DbNull,
    changeReason: item.changeReason,
    ...(item.envelope
      ? {
          ciphertext: new Uint8Array(item.envelope.ciphertext),
          iv: new Uint8Array(item.envelope.iv),
          authTag: new Uint8Array(item.envelope.authTag),
          encryptedDataKey: new Uint8Array(item.envelope.encryptedDataKey),
          algorithm: 'AES_256_GCM' as const,
          envelopeVersion: item.envelope.envelopeVersion,
          encryptionKeyId: item.envelope.encryptionKeyId,
          kmsKeyVersion: item.envelope.kmsKeyVersion,
        }
      : {}),
  };
}

function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * Change requests, their items, decisions and reviewer assignments. Reads
 * never select an encrypted column except {@link storedItems}, which the
 * execution engine uses to apply an approved proposal.
 */
export class ChangeRequestRepository {
  constructor(private readonly db: DbClient) {}

  async create(
    scope: EnvironmentScope,
    request: NewChangeRequest,
    items: NewChangeRequestItem[],
    reviewerIds: string[],
  ): Promise<void> {
    await this.db.changeRequest.create({
      data: {
        ...request,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        environmentId: scope.environmentId,
      },
    });
    if (items.length > 0) {
      await this.db.changeRequestItem.createMany({
        data: items.map((item) => itemData(scope.workspaceId, request.id, item)),
      });
    }
    await this.addReviewers(scope.workspaceId, request.id, reviewerIds, request.requestedById);
  }

  /** A request about an environment. Null for a workspace request: use {@link getAny}. */
  async get(workspaceId: string, id: string): Promise<ChangeRequestRecord | null> {
    return toEnvironmentRecord(
      await this.db.changeRequest.findFirst({
        where: { id, workspaceId, ...NOT_WORKSPACE },
        select: requestSelect,
      }),
    );
  }

  /** A request of either scope, for code that handles both. */
  async getAny(workspaceId: string, id: string): Promise<AnyChangeRequestRecord | null> {
    const row = await this.db.changeRequest.findFirst({
      where: { id, workspaceId },
      select: requestSelect,
    });
    return row ? toRecord(row) : null;
  }

  async getInProject(scope: ProjectScope, id: string): Promise<ChangeRequestRecord | null> {
    return toEnvironmentRecord(
      await this.db.changeRequest.findFirst({
        where: {
          id,
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          ...NOT_WORKSPACE,
        },
        select: requestSelect,
      }),
    );
  }

  /** Stores a request that belongs to the workspace. It has no items. */
  async createWorkspaceRequest(
    workspaceId: string,
    request: NewChangeRequest & { executeAfter: Date | null },
    reviewerIds: string[],
  ): Promise<void> {
    await this.db.changeRequest.create({
      data: { ...request, workspaceId, projectId: null, environmentId: null },
    });
    await this.addReviewers(workspaceId, request.id, reviewerIds, request.requestedById);
  }

  async getWorkspaceRequest(
    workspaceId: string,
    id: string,
  ): Promise<WorkspaceChangeRequestRecord | null> {
    const row = await this.db.changeRequest.findFirst({
      where: { id, workspaceId, kind: WORKSPACE_REQUEST_KIND },
      select: requestSelect,
    });
    if (!row) return null;
    const record = toRecord(row);
    return record.kind === WORKSPACE_REQUEST_KIND ? record : null;
  }

  /** Requests about the workspace itself, newest first. */
  async listWorkspaceRequests(
    workspaceId: string,
    page: { take: number; skip: number },
  ): Promise<{ items: WorkspaceChangeRequestRecord[]; total: number }> {
    const where = { workspaceId, kind: WORKSPACE_REQUEST_KIND } as const;
    const [rows, total] = await Promise.all([
      this.db.changeRequest.findMany({
        where,
        select: requestSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...page,
      }),
      this.db.changeRequest.count({ where }),
    ]);
    return {
      items: rows.flatMap((row) => {
        const record = toRecord(row);
        return record.kind === WORKSPACE_REQUEST_KIND ? [record] : [];
      }),
      total,
    };
  }

  /** A workspace request in review, if one is open. At most one is allowed at a time. */
  async openWorkspaceRequest(workspaceId: string): Promise<{ id: string } | null> {
    return this.db.changeRequest.findFirst({
      where: {
        workspaceId,
        kind: WORKSPACE_REQUEST_KIND,
        status: { in: ['PENDING_REVIEW', 'APPROVED', 'EXECUTING'] },
      },
      select: { id: true },
    });
  }

  /** Workspace requests whose delay has passed and that nobody decided or cancelled. */
  async dueDelayed(now: Date, limit: number): Promise<{ id: string; workspaceId: string }[]> {
    return this.db.changeRequest.findMany({
      where: {
        kind: WORKSPACE_REQUEST_KIND,
        status: 'PENDING_REVIEW',
        executeAfter: { lte: now },
      },
      select: { id: true, workspaceId: true },
      orderBy: { executeAfter: 'asc' },
      take: limit,
    });
  }

  /** Approved workspace requests waiting for a worker to carry them out. */
  async approvedWorkspaceRequests(limit: number): Promise<{ id: string; workspaceId: string }[]> {
    return this.db.changeRequest.findMany({
      where: { kind: WORKSPACE_REQUEST_KIND, status: 'APPROVED' },
      select: { id: true, workspaceId: true },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  }

  /** Serialises decisions, revisions and execution of one request. Call inside a transaction. */
  async lock(id: string): Promise<void> {
    await this.db.$queryRaw`SELECT 1 FROM "change_requests" WHERE "id" = ${id}::uuid FOR UPDATE`;
  }

  /**
   * Locks the request unless another transaction holds it. False means it is
   * being worked on right now, or is gone; the caller leaves it for later.
   */
  async tryLock(id: string): Promise<boolean> {
    const rows = await this.db.$queryRaw<unknown[]>`
      SELECT 1 FROM "change_requests" WHERE "id" = ${id}::uuid FOR UPDATE SKIP LOCKED`;
    return rows.length === 1;
  }

  async list(
    filter: ChangeRequestListFilter,
  ): Promise<{ items: ChangeRequestRecord[]; total: number }> {
    const me = Prisma.sql`${filter.userId}::uuid`;
    const conditions: Prisma.Sql[] = [
      Prisma.sql`cr."workspace_id" = ${filter.workspaceId}::uuid`,
      // Workspace requests have their own list; they belong to no project.
      Prisma.sql`cr."kind"::text <> ${WORKSPACE_REQUEST_KIND}`,
      Prisma.sql`(cr."environment_id" = ANY(${filter.visibleEnvironmentIds}::uuid[]) OR cr."requested_by_id" = ${me})`,
      Prisma.sql`(cr."status"::text <> 'DRAFT' OR cr."requested_by_id" = ${me})`,
    ];
    if (filter.projectId) conditions.push(Prisma.sql`cr."project_id" = ${filter.projectId}::uuid`);
    if (filter.environmentId) {
      conditions.push(Prisma.sql`cr."environment_id" = ${filter.environmentId}::uuid`);
    }
    if (filter.q) conditions.push(Prisma.sql`cr."title" ILIKE ${likePattern(filter.q)}`);
    switch (filter.view) {
      case 'pending_review':
        conditions.push(Prisma.sql`cr."status"::text = 'PENDING_REVIEW'`);
        conditions.push(Prisma.sql`cr."requested_by_id" <> ${me}`);
        conditions.push(Prisma.sql`(
          (cr."kind"::text <> 'ACCESS_GRANT' AND cr."environment_id" = ANY(${filter.reviewEnvironmentIds}::uuid[]))
          OR (cr."kind"::text = 'ACCESS_GRANT' AND cr."environment_id" = ANY(${filter.grantEnvironmentIds}::uuid[]))
        )`);
        conditions.push(Prisma.sql`NOT EXISTS (
          SELECT 1 FROM "change_approvals" a
          WHERE a."change_request_id" = cr."id" AND a."reviewer_id" = ${me} AND a."revision" = cr."revision"
        )`);
        break;
      case 'requested':
        conditions.push(Prisma.sql`cr."requested_by_id" = ${me}`);
        break;
      case 'approved':
        conditions.push(Prisma.sql`cr."status"::text IN ('APPROVED', 'EXECUTING')`);
        break;
      case 'rejected':
        conditions.push(Prisma.sql`cr."status"::text = 'REJECTED'`);
        break;
      case 'expired':
        conditions.push(Prisma.sql`cr."status"::text = 'EXPIRED'`);
        break;
      case 'completed':
        conditions.push(Prisma.sql`cr."status"::text IN ('APPLIED', 'FAILED', 'CANCELLED')`);
        break;
      case 'all':
        break;
    }
    const where = Prisma.join(conditions, ' AND ');
    const [rows, counted] = await Promise.all([
      this.db.$queryRaw<{ id: string }[]>`
        SELECT cr."id" FROM "change_requests" cr
        WHERE ${where}
        ORDER BY cr."created_at" DESC, cr."id" DESC
        LIMIT ${filter.take} OFFSET ${filter.skip}`,
      this.db.$queryRaw<{ total: bigint }[]>`
        SELECT count(*) AS "total" FROM "change_requests" cr WHERE ${where}`,
    ]);
    const ids = rows.map((r) => r.id);
    const found = await this.db.changeRequest.findMany({
      where: { id: { in: ids }, ...NOT_WORKSPACE },
      select: requestSelect,
    });
    const byId = new Map(found.flatMap((r) => toEnvironmentRecord(r) ?? []).map((r) => [r.id, r]));
    return {
      items: ids.flatMap((id) => byId.get(id) ?? []),
      total: Number(counted[0]?.total ?? 0),
    };
  }

  /** Moves the request only if it is still in one of `from`. */
  async transition(
    id: string,
    from: readonly ChangeRequestStatus[],
    to: ChangeRequestStatus,
    data: {
      now: Date;
      appliedById?: string;
      outcome?: Prisma.InputJsonObject;
      requiredApprovals?: number;
    },
  ): Promise<boolean> {
    const closed = ['REJECTED', 'CANCELLED', 'EXPIRED', 'APPLIED', 'FAILED'].includes(to);
    const result = await this.db.changeRequest.updateMany({
      where: { id, status: { in: [...from] } },
      data: {
        status: to,
        ...(to === 'PENDING_REVIEW' ? { submittedAt: data.now } : {}),
        ...(to === 'EXECUTING' ? { executionStartedAt: data.now } : {}),
        ...(to === 'APPLIED' ? { appliedAt: data.now, appliedById: data.appliedById ?? null } : {}),
        ...(closed ? { closedAt: data.now } : {}),
        ...(data.outcome ? { outcome: data.outcome } : {}),
        ...(data.requiredApprovals === undefined
          ? {}
          : { requiredApprovals: data.requiredApprovals }),
      },
    });
    return result.count === 1;
  }

  /**
   * Replaces the proposal with a new revision. The superseded items are
   * deleted, encrypted proposals included, so a withdrawn value does not
   * linger; decisions on earlier revisions stay as history and stop counting.
   */
  async revise(
    scope: { workspaceId: string },
    id: string,
    data: {
      title?: string | undefined;
      description?: string | null | undefined;
      revision: number;
      proposalDigest: string;
      summary: Prisma.InputJsonObject;
      payload: Prisma.InputJsonObject;
      items: NewChangeRequestItem[] | null;
    },
  ): Promise<void> {
    if (data.items) {
      await this.db.changeRequestItem.deleteMany({ where: { changeRequestId: id } });
      if (data.items.length > 0) {
        await this.db.changeRequestItem.createMany({
          data: data.items.map((item) => itemData(scope.workspaceId, id, item)),
        });
      }
    }
    await this.db.changeRequest.update({
      where: { id },
      data: {
        ...(data.title === undefined ? {} : { title: data.title }),
        ...(data.description === undefined ? {} : { description: data.description }),
        revision: data.revision,
        proposalDigest: data.proposalDigest,
        summary: data.summary,
        payload: data.payload,
      },
    });
  }

  async updateText(
    id: string,
    data: { title?: string | undefined; description?: string | null | undefined },
  ): Promise<void> {
    await this.db.changeRequest.update({
      where: { id },
      data: {
        ...(data.title === undefined ? {} : { title: data.title }),
        ...(data.description === undefined ? {} : { description: data.description }),
      },
    });
  }

  async addDecision(input: {
    workspaceId: string;
    changeRequestId: string;
    reviewerId: string;
    decision: ApprovalDecision;
    comment: string | null;
    revision: number;
    proposalDigest: string | null;
  }): Promise<void> {
    await this.db.changeApproval.create({ data: input });
  }

  private async addReviewers(
    workspaceId: string,
    changeRequestId: string,
    reviewerIds: string[],
    assignedById: string,
  ): Promise<void> {
    if (reviewerIds.length === 0) return;
    await this.db.changeRequestReviewer.createMany({
      data: reviewerIds.map((reviewerId) => ({
        workspaceId,
        changeRequestId,
        reviewerId,
        assignedById,
      })),
      skipDuplicates: true,
    });
  }

  /** Makes the assignment exactly `reviewerIds`. Returns the people newly asked. */
  async setReviewers(
    workspaceId: string,
    changeRequestId: string,
    reviewerIds: string[],
    assignedById: string,
  ): Promise<string[]> {
    const existing = await this.db.changeRequestReviewer.findMany({
      where: { changeRequestId },
      select: { reviewerId: true },
    });
    const before = new Set(existing.map((r) => r.reviewerId));
    const after = new Set(reviewerIds);
    const removed = [...before].filter((id) => !after.has(id));
    const added = reviewerIds.filter((id) => !before.has(id));
    if (removed.length > 0) {
      await this.db.changeRequestReviewer.deleteMany({
        where: { changeRequestId, reviewerId: { in: removed } },
      });
    }
    await this.addReviewers(workspaceId, changeRequestId, added, assignedById);
    return added;
  }

  /** The items with their encrypted proposals, for applying an approved request. */
  async storedItems(changeRequestId: string): Promise<StoredChangeRequestItem[]> {
    const rows = await this.db.changeRequestItem.findMany({
      where: { changeRequestId },
      select: {
        ...itemSelect,
        ciphertext: true,
        iv: true,
        authTag: true,
        encryptedDataKey: true,
        algorithm: true,
        envelopeVersion: true,
        kmsKeyVersion: true,
        encryptionKey: { select: { kmsProvider: true, kmsKeyRef: true } },
      },
      orderBy: { secretKey: 'asc' },
    });
    return rows.map((row) => {
      const {
        ciphertext,
        iv,
        authTag,
        encryptedDataKey,
        algorithm,
        envelopeVersion,
        kmsKeyVersion,
        encryptionKey,
        ...item
      } = row;
      const complete =
        ciphertext && iv && authTag && encryptedDataKey && algorithm && envelopeVersion !== null;
      return {
        ...item,
        proposed:
          complete && encryptionKey
            ? {
                versionId: item.id,
                versionNumber: 0,
                envelopeVersion,
                algorithm,
                kmsProvider: encryptionKey.kmsProvider,
                kmsKeyRef: encryptionKey.kmsKeyRef,
                kmsKeyVersion,
                ciphertext: Buffer.from(ciphertext),
                iv: Buffer.from(iv),
                authTag: Buffer.from(authTag),
                encryptedDataKey: Buffer.from(encryptedDataKey),
              }
            : null,
      };
    });
  }

  /** Requests past their expiry that nothing has finished yet. */
  async expired(now: Date, limit: number) {
    return this.db.changeRequest.findMany({
      where: {
        status: { in: ['DRAFT', 'PENDING_REVIEW', 'APPROVED', 'CONFLICTED'] },
        expiresAt: { lte: now },
      },
      select: {
        id: true,
        workspaceId: true,
        projectId: true,
        environmentId: true,
        requestedById: true,
        title: true,
      },
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
  }

  /** Requests whose execution started and never reported back. */
  async staleExecuting(before: Date, limit: number) {
    return this.db.changeRequest.findMany({
      where: { status: 'EXECUTING', executionStartedAt: { lte: before } },
      select: {
        id: true,
        workspaceId: true,
        projectId: true,
        environmentId: true,
        requestedById: true,
        title: true,
      },
      orderBy: { executionStartedAt: 'asc' },
      take: limit,
    });
  }

  /** The audit trail of one request, oldest first. */
  async activity(workspaceId: string, changeRequestId: string, take: number) {
    const rows = await this.db.auditEvent.findMany({
      where: { workspaceId, resourceType: 'change_request', resourceId: changeRequestId },
      select: {
        id: true,
        action: true,
        outcome: true,
        occurredAt: true,
        actorUserId: true,
        metadata: true,
      },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      take,
    });
    const actorIds = [...new Set(rows.flatMap((r) => (r.actorUserId ? [r.actorUserId] : [])))];
    const actors = actorIds.length
      ? await this.db.user.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, email: true, displayName: true },
        })
      : [];
    const byId = new Map(actors.map((a) => [a.id, a]));
    return rows.map(({ actorUserId, ...row }) => {
      const actor = actorUserId ? byId.get(actorUserId) : undefined;
      return {
        ...row,
        actor: actor ? { email: actor.email, displayName: actor.displayName } : null,
      };
    });
  }

  /** The stored version a rollback item points at, inside the request's environment. */
  async versionNumbers(secretVersionIds: string[]): Promise<Map<string, number>> {
    if (secretVersionIds.length === 0) return new Map();
    const rows = await this.db.secretVersion.findMany({
      where: { id: { in: secretVersionIds } },
      select: { id: true, versionNumber: true },
    });
    return new Map(rows.map((r) => [r.id, r.versionNumber]));
  }
}

const commentSelect = {
  id: true,
  changeRequestId: true,
  parentId: true,
  authorId: true,
  body: true,
  mentions: true,
  resolvedAt: true,
  editedAt: true,
  deletedAt: true,
  createdAt: true,
  author: userRef,
  resolvedBy: userRef,
} as const;

export type ChangeRequestCommentRecord = Prisma.ChangeRequestCommentGetPayload<{
  select: typeof commentSelect;
}>;

/** The discussion of one change request. Bodies are plain text. */
export class ChangeRequestCommentRepository {
  constructor(private readonly db: DbClient) {}

  async list(changeRequestId: string, take: number): Promise<ChangeRequestCommentRecord[]> {
    return this.db.changeRequestComment.findMany({
      where: { changeRequestId },
      select: commentSelect,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take,
    });
  }

  async get(changeRequestId: string, id: string): Promise<ChangeRequestCommentRecord | null> {
    return this.db.changeRequestComment.findFirst({
      where: { id, changeRequestId },
      select: commentSelect,
    });
  }

  count(changeRequestId: string): Promise<number> {
    return this.db.changeRequestComment.count({ where: { changeRequestId } });
  }

  async create(input: {
    id: string;
    workspaceId: string;
    changeRequestId: string;
    parentId: string | null;
    authorId: string;
    body: string;
    mentions: string[];
  }): Promise<void> {
    await this.db.changeRequestComment.create({ data: input });
  }

  async edit(id: string, body: string, now: Date): Promise<boolean> {
    const result = await this.db.changeRequestComment.updateMany({
      where: { id, deletedAt: null },
      data: { body, editedAt: now },
    });
    return result.count === 1;
  }

  /** Keeps the row so replies keep their place; the text is gone. */
  async remove(id: string, userId: string, now: Date): Promise<boolean> {
    const result = await this.db.changeRequestComment.updateMany({
      where: { id, deletedAt: null },
      data: { body: null, mentions: [], deletedAt: now, deletedById: userId },
    });
    return result.count === 1;
  }

  async setResolved(id: string, resolved: { userId: string; now: Date } | null): Promise<void> {
    await this.db.changeRequestComment.update({
      where: { id },
      data: resolved
        ? { resolvedAt: resolved.now, resolvedById: resolved.userId }
        : { resolvedAt: null, resolvedById: null },
    });
  }

  async users(ids: string[]) {
    if (ids.length === 0) return [];
    return this.db.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, email: true, displayName: true },
    });
  }
}

const grantSelect = {
  id: true,
  workspaceId: true,
  projectId: true,
  environmentId: true,
  userId: true,
  workspaceMembershipId: true,
  roleKey: true,
  roleName: true,
  permissions: true,
  reason: true,
  status: true,
  accessPolicyId: true,
  changeRequestId: true,
  expiresAt: true,
  revokedAt: true,
  createdAt: true,
  user: userRef,
  grantedBy: userRef,
  revokedBy: userRef,
  environment: environmentRef,
} as const;

export type TemporaryAccessGrantRecord = Prisma.TemporaryAccessGrantGetPayload<{
  select: typeof grantSelect;
}>;

export interface TemporaryAccessListFilter {
  workspaceId: string;
  userId: string;
  /** Environments whose grants the caller manages; elsewhere they see only their own. */
  managedEnvironmentIds: string[];
  status: 'active' | 'expired' | 'revoked' | 'all';
  projectId?: string | undefined;
  environmentId?: string | undefined;
  now: Date;
  skip: number;
  take: number;
}

/**
 * History of time limited grants. The access itself lives in
 * `access_policies`; these rows say who got what, why and until when.
 */
export class TemporaryAccessRepository {
  constructor(private readonly db: DbClient) {}

  async create(input: {
    id: string;
    workspaceId: string;
    projectId: string;
    environmentId: string;
    userId: string;
    workspaceMembershipId: string;
    roleKey: string;
    roleName: string;
    permissions: string[];
    reason: string;
    accessPolicyId: string;
    changeRequestId: string | null;
    grantedById: string;
    expiresAt: Date;
  }): Promise<void> {
    await this.db.temporaryAccessGrant.create({ data: input });
  }

  async get(workspaceId: string, id: string): Promise<TemporaryAccessGrantRecord | null> {
    return this.db.temporaryAccessGrant.findFirst({
      where: { id, workspaceId },
      select: grantSelect,
    });
  }

  async list(
    filter: TemporaryAccessListFilter,
  ): Promise<{ items: TemporaryAccessGrantRecord[]; total: number }> {
    const status: Prisma.TemporaryAccessGrantWhereInput =
      filter.status === 'active'
        ? { status: 'ACTIVE', expiresAt: { gt: filter.now } }
        : filter.status === 'expired'
          ? {
              OR: [{ status: 'EXPIRED' }, { status: 'ACTIVE', expiresAt: { lte: filter.now } }],
            }
          : filter.status === 'revoked'
            ? { status: 'REVOKED' }
            : {};
    const where: Prisma.TemporaryAccessGrantWhereInput = {
      workspaceId: filter.workspaceId,
      ...(filter.projectId ? { projectId: filter.projectId } : {}),
      ...(filter.environmentId ? { environmentId: filter.environmentId } : {}),
      AND: [
        status,
        {
          OR: [{ environmentId: { in: filter.managedEnvironmentIds } }, { userId: filter.userId }],
        },
      ],
    };
    const [items, total] = await Promise.all([
      this.db.temporaryAccessGrant.findMany({
        where,
        select: grantSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: filter.skip,
        take: filter.take,
      }),
      this.db.temporaryAccessGrant.count({ where }),
    ]);
    return { items, total };
  }

  /** Ends an active grant. Conditional, so a grant is revoked or expired once. */
  async close(
    id: string,
    status: Exclude<TemporaryAccessStatus, 'ACTIVE'>,
    now: Date,
    revokedById: string | null,
  ): Promise<boolean> {
    const result = await this.db.temporaryAccessGrant.updateMany({
      where: { id, status: 'ACTIVE' },
      data: {
        status,
        accessPolicyId: null,
        ...(status === 'REVOKED' ? { revokedAt: now, revokedById } : {}),
      },
    });
    return result.count === 1;
  }

  async removePolicy(accessPolicyId: string): Promise<void> {
    await this.db.accessPolicy.deleteMany({ where: { id: accessPolicyId } });
  }

  async due(now: Date, limit: number) {
    return this.db.temporaryAccessGrant.findMany({
      where: { status: 'ACTIVE', expiresAt: { lte: now } },
      select: grantSelect,
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
  }

  /** Active rows whose grant was removed some other way (the plain access route). */
  async orphaned(limit: number) {
    return this.db.temporaryAccessGrant.findMany({
      where: { status: 'ACTIVE', accessPolicyId: null },
      select: grantSelect,
      take: limit,
    });
  }

  async expiringSoon(now: Date, until: Date, limit: number) {
    return this.db.temporaryAccessGrant.findMany({
      where: {
        status: 'ACTIVE',
        expiresAt: { gt: now, lte: until },
        expiringNotifiedAt: null,
      },
      select: grantSelect,
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
  }

  async markExpiringNotified(id: string, now: Date): Promise<void> {
    await this.db.temporaryAccessGrant.updateMany({
      where: { id, expiringNotifiedAt: null },
      data: { expiringNotifiedAt: now },
    });
  }

  /** Whether the member already holds this role on the environment, in any form. */
  async policyExists(
    scope: EnvironmentScope,
    workspaceMembershipId: string,
    roleId: string,
  ): Promise<boolean> {
    const found = await this.db.accessPolicy.findFirst({
      where: {
        workspaceId: scope.workspaceId,
        environmentId: scope.environmentId,
        workspaceMembershipId,
        roleId,
      },
      select: { id: true },
    });
    return found !== null;
  }
}

const shareSelect = {
  id: true,
  workspaceId: true,
  projectId: true,
  environmentId: true,
  secretId: true,
  secretVersionId: true,
  mode: true,
  recipientUserId: true,
  requireAuthentication: true,
  maxRetrievals: true,
  retrievalCount: true,
  note: true,
  createdById: true,
  expiresAt: true,
  revokedAt: true,
  lastRetrievedAt: true,
  createdAt: true,
  recipient: userRef,
  createdBy: userRef,
  secret: { select: { id: true, key: true, type: true, deletedAt: true } },
  version: { select: { versionNumber: true } },
  environment: {
    select: {
      id: true,
      name: true,
      status: true,
      deletedAt: true,
      isProtected: true,
      project: {
        select: {
          id: true,
          name: true,
          status: true,
          deletedAt: true,
          workspace: { select: { id: true, name: true, deletedAt: true, archivedAt: true } },
        },
      },
    },
  },
} as const;

export type SecretShareRecord = Prisma.SecretShareGetPayload<{ select: typeof shareSelect }>;

/**
 * Expiring shares of one secret version. A share row never holds a value or
 * a token; {@link storedVersion} reads the encrypted version it points at.
 */
export class SecretShareRepository {
  constructor(private readonly db: DbClient) {}

  async create(
    scope: EnvironmentScope,
    input: {
      id: string;
      secretId: string;
      secretVersionId: string;
      mode: SecretShareMode;
      tokenDigest: Uint8Array | null;
      recipientUserId: string | null;
      requireAuthentication: boolean;
      maxRetrievals: number;
      note: string | null;
      createdById: string;
      expiresAt: Date;
    },
  ): Promise<void> {
    await this.db.secretShare.create({
      data: {
        ...input,
        tokenDigest: input.tokenDigest ? new Uint8Array(input.tokenDigest) : null,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        environmentId: scope.environmentId,
      },
    });
  }

  async get(scope: EnvironmentScope, id: string): Promise<SecretShareRecord | null> {
    return this.db.secretShare.findFirst({
      where: {
        id,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        environmentId: scope.environmentId,
      },
      select: shareSelect,
    });
  }

  /** By id alone, for the recipient, who has no access to the environment. */
  async byId(id: string): Promise<SecretShareRecord | null> {
    return this.db.secretShare.findUnique({ where: { id }, select: shareSelect });
  }

  async byTokenDigest(tokenDigest: Uint8Array): Promise<SecretShareRecord | null> {
    return this.db.secretShare.findUnique({
      where: { tokenDigest: new Uint8Array(tokenDigest) },
      select: shareSelect,
    });
  }

  async list(
    scope: EnvironmentScope,
    filter: {
      status: 'active' | 'inactive' | 'all';
      secretId?: string | undefined;
      /** Null lists everyone's shares; otherwise only this person's. */
      createdById: string | null;
      now: Date;
      skip: number;
      take: number;
    },
  ): Promise<{ items: SecretShareRecord[]; total: number }> {
    const live: Prisma.SecretShareWhereInput = {
      revokedAt: null,
      expiresAt: { gt: filter.now },
      retrievalCount: { lt: this.db.secretShare.fields.maxRetrievals },
    };
    const where: Prisma.SecretShareWhereInput = {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
      ...(filter.secretId ? { secretId: filter.secretId } : {}),
      ...(filter.createdById ? { createdById: filter.createdById } : {}),
      ...(filter.status === 'active' ? live : filter.status === 'inactive' ? { NOT: live } : {}),
    };
    const [items, total] = await Promise.all([
      this.db.secretShare.findMany({
        where,
        select: shareSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: filter.skip,
        take: filter.take,
      }),
      this.db.secretShare.count({ where }),
    ]);
    return { items, total };
  }

  async received(userId: string, since: Date, take: number): Promise<SecretShareRecord[]> {
    return this.db.secretShare.findMany({
      where: { recipientUserId: userId, mode: 'RECIPIENT', expiresAt: { gt: since } },
      select: shareSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
    });
  }

  /** The encrypted version a share points at, with the scope its value is bound to. */
  async storedVersion(share: {
    secretId: string;
    secretVersionId: string;
  }): Promise<StoredSecretVersion | null> {
    const version = await this.db.secretVersion.findFirst({
      where: { id: share.secretVersionId, secretId: share.secretId },
      select: storedVersionSelect,
    });
    return version ? toStoredVersion(version) : null;
  }

  /**
   * Takes one retrieval, atomically. A single UPDATE checks revocation,
   * expiry and the remaining count and increments it, so two requests racing
   * for the last retrieval cannot both succeed. Returns the new count, or
   * null when the share is no longer available.
   */
  async consume(id: string, now: Date): Promise<{ retrievalCount: number } | null> {
    const rows = await this.db.$queryRaw<{ retrieval_count: number }[]>`
      UPDATE "secret_shares"
      SET "retrieval_count" = "retrieval_count" + 1, "last_retrieved_at" = ${now}
      WHERE "id" = ${id}::uuid
        AND "revoked_at" IS NULL
        AND "expires_at" > ${now}
        AND "retrieval_count" < "max_retrievals"
      RETURNING "retrieval_count"`;
    const row = rows[0];
    return row ? { retrievalCount: row.retrieval_count } : null;
  }

  async revoke(id: string, userId: string, now: Date): Promise<boolean> {
    const result = await this.db.secretShare.updateMany({
      where: { id, revokedAt: null },
      data: { revokedAt: now, revokedById: userId },
    });
    return result.count === 1;
  }

  async recordAccess(input: {
    workspaceId: string;
    shareId: string;
    outcome: 'RETRIEVED' | 'REFUSED';
    reason: string | null;
    userId: string | null;
    ipAddress: string | null;
    userAgent: string | null;
  }): Promise<void> {
    await this.db.secretShareAccess.create({ data: input });
  }

  refusals(shareId: string): Promise<number> {
    return this.db.secretShareAccess.count({ where: { shareId, outcome: 'REFUSED' } });
  }

  async accesses(shareId: string, take: number) {
    return this.db.secretShareAccess.findMany({
      where: { shareId },
      select: { id: true, outcome: true, reason: true, createdAt: true, user: userRef },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
    });
  }

  /** Shares that ran out of time without their creator having been told. */
  async expiredUnnotified(now: Date, limit: number) {
    return this.db.secretShare.findMany({
      where: { expiresAt: { lte: now }, revokedAt: null, expiredNotifiedAt: null },
      select: shareSelect,
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
  }

  async markExpiredNotified(id: string, now: Date): Promise<void> {
    await this.db.secretShare.updateMany({
      where: { id, expiredNotifiedAt: null },
      data: { expiredNotifiedAt: now },
    });
  }

  async purgeOlderThan(before: Date, limit: number): Promise<number> {
    const rows = await this.db.secretShare.findMany({
      where: { expiresAt: { lt: before } },
      select: { id: true },
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
    if (rows.length === 0) return 0;
    const result = await this.db.secretShare.deleteMany({
      where: { id: { in: rows.map((r) => r.id) } },
    });
    return result.count;
  }
}

/** Integration approvals across a workspace, for the unified inbox. */
export interface InboxIntegrationApproval {
  id: string;
  projectId: string;
  environmentId: string;
  kind: string;
  status: string;
  target: string | null;
  requiredApprovals: number;
  requestedById: string | null;
  expiresAt: Date;
  createdAt: Date;
  requestedBy: { id: string; email: string; displayName: string | null } | null;
  environment: { id: string; name: string; isProtected: boolean };
  projectName: string;
  approvals: number;
  decidedByCaller: boolean;
}

export class ApprovalInboxRepository {
  constructor(private readonly db: DbClient) {}

  async integrationApprovals(filter: {
    workspaceId: string;
    userId: string;
    statuses: ('PENDING' | 'APPROVED' | 'DENIED' | 'CANCELLED' | 'EXPIRED')[] | null;
    environmentIds: string[];
    requestedByCaller: boolean;
    projectId?: string | undefined;
    take: number;
  }): Promise<InboxIntegrationApproval[]> {
    const rows = await this.db.integrationApproval.findMany({
      where: {
        workspaceId: filter.workspaceId,
        ...(filter.projectId ? { projectId: filter.projectId } : {}),
        ...(filter.statuses ? { status: { in: filter.statuses } } : {}),
        ...(filter.requestedByCaller
          ? { requestedById: filter.userId }
          : { environmentId: { in: filter.environmentIds } }),
      },
      select: {
        id: true,
        projectId: true,
        environmentId: true,
        kind: true,
        status: true,
        target: true,
        requiredApprovals: true,
        requestedById: true,
        expiresAt: true,
        createdAt: true,
        requestedBy: userRef,
        environment: {
          select: { id: true, name: true, isProtected: true, project: { select: { name: true } } },
        },
        decisions: { select: { reviewerId: true, decision: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filter.take,
    });
    return rows.map(({ decisions, environment, ...row }) => ({
      ...row,
      environment: {
        id: environment.id,
        name: environment.name,
        isProtected: environment.isProtected,
      },
      projectName: environment.project.name,
      approvals: decisions.filter((d) => d.decision === 'APPROVED').length,
      decidedByCaller: decisions.some((d) => d.reviewerId === filter.userId),
    }));
  }
}
