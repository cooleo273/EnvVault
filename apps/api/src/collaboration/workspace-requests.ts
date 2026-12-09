import { HttpStatus, Logger } from '@nestjs/common';
import {
  createRepositories,
  type Prisma,
  type PrismaClient,
  type Repositories,
  withTransaction,
  type WorkspaceChangeRequestRecord,
} from '@envvault/database';
import {
  AUTH_ERROR_CODES,
  COLLABORATION_ERROR_CODES,
  type CreateWorkspaceKeyChangeInput,
  NOTIFICATION_TYPES,
  WORKSPACE_REQUEST_DELAY_HOURS,
  WORKSPACE_REQUEST_KIND,
  WORKSPACE_REQUEST_TTL_DAYS,
  type WorkspaceChangeRequest,
  type WorkspaceChangeRequestList,
  type WorkspaceKeyProvider,
} from '@envvault/shared';
import type { AuthorizedWorkspace, Principal } from '../auth/principal.js';
import { ApiException } from '../common/api-exception.js';
import { uuidV7 } from '../common/uuid-v7.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import { proposalDigest } from './proposal.js';
import { type ReviewStamp, reviewPrelude } from './review-rules.js';

const MANAGE = 'workspace_key:manage';
const READ = 'workspace_key:read';
const HOUR_MS = 3_600_000;

export interface WorkspaceCaller {
  principal: Pick<Principal, 'userId'>;
  workspace: AuthorizedWorkspace;
  requestId: string | null;
}

/** Settings a person may read back: never a credential. */
export type PublicKeySettings = Record<string, string | number | boolean | null>;

/**
 * What carries out a workspace key change. Approval, delay, digest binding
 * and the audit trail belong to the change request; this only knows keys.
 */
export interface WorkspaceKeyChangeHandler {
  /**
   * Checks a proposal before it is stored and returns the settings that may
   * be read back. A credential in the input is stored encrypted here, bound
   * to `requestId`, and never returned. Throws an ApiException to refuse.
   */
  propose(input: {
    workspaceId: string;
    requestId: string;
    provider: WorkspaceKeyProvider;
    settings: Record<string, unknown>;
  }): Promise<PublicKeySettings>;
  /** Everything that talks to a key provider. Never inside a database transaction. */
  prepare(record: WorkspaceChangeRequestRecord): Promise<unknown>;
  /** Writes the outcome of `prepare`, inside the transaction that marks the request applied. */
  commit(
    repos: Repositories,
    record: WorkspaceChangeRequestRecord,
    prepared: unknown,
  ): Promise<void>;
  /** Removes what `propose` stored for a request that will never be carried out. */
  discard(record: { id: string; workspaceId: string }): Promise<void>;
  /** Called once `commit` is durable, for what must follow outside its transaction. */
  applied?(record: WorkspaceChangeRequestRecord): Promise<void>;
  /** Unfinished work of earlier changes, a bounded amount per call. */
  maintain?(now: Date): Promise<void>;
}

const fail = (status: HttpStatus, code: string, message: string) =>
  new ApiException(status, code, message);
const notFound = () => fail(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Not found');
const forbidden = () =>
  fail(HttpStatus.FORBIDDEN, 'FORBIDDEN', 'You do not have permission to perform this action');

/** Until a deployment offers another key provider there is nothing to change to. */
export const NO_KEY_CHANGE_HANDLER: WorkspaceKeyChangeHandler = {
  propose: () =>
    Promise.reject(
      fail(
        HttpStatus.CONFLICT,
        COLLABORATION_ERROR_CODES.KEY_CHANGE_NOT_AVAILABLE,
        'This deployment offers no other key provider to change to.',
      ),
    ),
  prepare: () => Promise.reject(new Error('No key change handler')),
  commit: () => Promise.reject(new Error('No key change handler')),
  discard: () => Promise.resolve(),
};

interface Actor {
  principal: { userId: string };
  requestId: string | null;
}

/**
 * Change requests that belong to a workspace: today only a change of the key
 * that protects it. They live in the same table as every other request and
 * obey the same rules (a decision is bound to a revision and a digest, the
 * proposer never decides, the status moves only along the allowed table).
 * What differs is who may decide: holders of a workspace permission, not of
 * an environment's.
 *
 * When nobody else holds that permission the request waits out a delay in
 * place of a second decision. The server chooses that, never the client.
 */
export class WorkspaceRequests {
  private readonly logger = new Logger(WorkspaceRequests.name);
  private handler: WorkspaceKeyChangeHandler = NO_KEY_CHANGE_HANDLER;

  constructor(
    private readonly db: PrismaClient,
    private readonly notifications: NotificationsService,
  ) {}

  useHandler(handler: WorkspaceKeyChangeHandler): void {
    this.handler = handler;
  }

  private get repos(): Repositories {
    return createRepositories(this.db);
  }

  private holders(repos: Repositories, workspaceId: string): Promise<string[]> {
    return repos.securityAlerts.holdersOf(workspaceId, MANAGE);
  }

  private async audit(
    repos: Repositories,
    actor: Actor | null,
    record: { id: string; workspaceId: string },
    action: string,
    metadata: Prisma.InputJsonObject = {},
    outcome: 'SUCCESS' | 'FAILURE' | 'DENIED' = 'SUCCESS',
  ): Promise<void> {
    const event = {
      workspaceId: record.workspaceId,
      action,
      outcome,
      resourceType: 'change_request',
      resourceId: record.id,
      metadata,
    };
    if (actor) {
      await repos.audit.append({
        ...event,
        actorUserId: actor.principal.userId,
        requestId: actor.requestId,
      });
    } else {
      await repos.audit.appendSystem(event);
    }
  }

  private link(record: { id: string; workspaceId: string }): string {
    return `/workspaces/${record.workspaceId}/security/encryption?request=${record.id}`;
  }

  private tell(
    record: { id: string; workspaceId: string; title: string },
    type: (typeof NOTIFICATION_TYPES)[keyof typeof NOTIFICATION_TYPES],
    title: string,
    users: readonly (string | null)[],
    dedupe: string = type,
  ): Promise<void> {
    return this.notifications.notifyUsers({
      workspaceId: record.workspaceId,
      type,
      title,
      body: record.title,
      link: this.link(record),
      dedupe: `cr:${record.id}:${dedupe}`,
      users,
    });
  }

  private can(caller: WorkspaceCaller, permission: string): boolean {
    return caller.workspace.membership.permissions.includes(permission);
  }

  /* --------------------------------------------------------------- reading */

  private present(
    record: WorkspaceChangeRequestRecord,
    viewer: { userId: string; canManage: boolean },
    eligible: ReadonlySet<string>,
  ): WorkspaceChangeRequest {
    const payload = record.payload as { provider?: string; settings?: PublicKeySettings };
    const outcome = record.outcome as { code?: string | null; message?: string | null } | null;
    const current = record.approvals.filter((a) => a.revision === record.revision);
    const hasDecided = current.some((a) => a.reviewerId === viewer.userId);
    const isRequester = record.requestedById === viewer.userId;
    const open = record.status === 'PENDING_REVIEW';
    return {
      id: record.id,
      kind: WORKSPACE_REQUEST_KIND,
      status: record.status,
      title: record.title,
      description: record.description,
      revision: record.revision,
      proposalDigest: record.proposalDigest ?? '',
      workspaceId: record.workspaceId,
      project: null,
      environment: null,
      requestedBy: record.requestedBy,
      requiredApprovals: record.requiredApprovals,
      approvals: new Set(
        current
          .filter(
            (a) =>
              a.decision === 'APPROVED' &&
              a.reviewerId !== record.requestedById &&
              eligible.has(a.reviewerId),
          )
          .map((a) => a.reviewerId),
      ).size,
      keyChange: {
        provider: payload.provider === 'VAULT_TRANSIT' ? 'VAULT_TRANSIT' : 'PLATFORM',
        settings: payload.settings ?? {},
      },
      executeAfter: record.executeAfter?.toISOString() ?? null,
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
      outcome: outcome ? { code: outcome.code ?? null, message: outcome.message ?? null } : null,
      expiresAt: record.expiresAt?.toISOString() ?? null,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
      submittedAt: record.submittedAt?.toISOString() ?? null,
      appliedAt: record.appliedAt?.toISOString() ?? null,
      closedAt: record.closedAt?.toISOString() ?? null,
      viewer: {
        isRequester,
        hasDecided,
        canReview: open && viewer.canManage && !isRequester && !hasDecided,
        canCancel: (open || record.status === 'APPROVED') && (isRequester || viewer.canManage),
      },
    };
  }

  private async load(caller: WorkspaceCaller, id: string): Promise<WorkspaceChangeRequestRecord> {
    if (!this.can(caller, READ) && !this.can(caller, MANAGE)) throw notFound();
    const record = await this.repos.changeRequests.getWorkspaceRequest(
      caller.workspace.scope.workspaceId,
      id,
    );
    if (!record) throw notFound();
    return record;
  }

  private async view(
    caller: WorkspaceCaller,
    record: WorkspaceChangeRequestRecord,
  ): Promise<WorkspaceChangeRequest> {
    const eligible = new Set(await this.holders(this.repos, record.workspaceId));
    return this.present(
      record,
      { userId: caller.principal.userId, canManage: this.can(caller, MANAGE) },
      eligible,
    );
  }

  async get(caller: WorkspaceCaller, id: string): Promise<WorkspaceChangeRequest> {
    return this.view(caller, await this.load(caller, id));
  }

  async list(
    caller: WorkspaceCaller,
    query: { page: number; pageSize: number },
  ): Promise<WorkspaceChangeRequestList> {
    if (!this.can(caller, READ) && !this.can(caller, MANAGE)) throw forbidden();
    const workspaceId = caller.workspace.scope.workspaceId;
    const { items, total } = await this.repos.changeRequests.listWorkspaceRequests(workspaceId, {
      take: query.pageSize,
      skip: (query.page - 1) * query.pageSize,
    });
    const eligible = new Set(await this.holders(this.repos, workspaceId));
    const viewer = { userId: caller.principal.userId, canManage: this.can(caller, MANAGE) };
    return {
      items: items.map((record) => this.present(record, viewer, eligible)),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  /* -------------------------------------------------------------- proposing */

  async create(
    caller: WorkspaceCaller,
    input: CreateWorkspaceKeyChangeInput & { settings: Record<string, unknown> },
  ): Promise<WorkspaceChangeRequest> {
    const workspaceId = caller.workspace.scope.workspaceId;
    const userId = caller.principal.userId;
    const target = { id: workspaceId, workspaceId };
    if (!this.can(caller, MANAGE)) {
      await this.audit(this.repos, caller, target, 'change_request.created', {}, 'DENIED');
      throw forbidden();
    }
    if (!(await this.repos.authState.findActiveStepUpExpiry(userId))) {
      throw fail(
        HttpStatus.FORBIDDEN,
        AUTH_ERROR_CODES.STEP_UP_REQUIRED,
        'Confirm your password to change the key that protects this workspace',
      );
    }
    if (await this.repos.changeRequests.openWorkspaceRequest(workspaceId)) {
      throw fail(
        HttpStatus.CONFLICT,
        COLLABORATION_ERROR_CODES.KEY_CHANGE_IN_PROGRESS,
        'This workspace already has a key change waiting or running.',
      );
    }
    const id = uuidV7();
    const settings = await this.handler.propose({
      workspaceId,
      requestId: id,
      provider: input.provider,
      settings: input.settings,
    });
    const payload = { provider: input.provider, settings };
    const now = new Date();
    const record = { id, workspaceId, title: `Change the workspace key to ${input.provider}` };
    try {
      const others = await withTransaction(this.db, async (tx) => {
        const repos = createRepositories(tx);
        // Serialised per workspace, so two proposals cannot both find none open.
        await tx.$queryRaw`
          SELECT 1 AS "locked" FROM (
            SELECT pg_advisory_xact_lock(hashtextextended(${`workspace-key-change:${workspaceId}`}, 0))
          ) AS "lock"`;
        if (await repos.changeRequests.openWorkspaceRequest(workspaceId)) {
          throw fail(
            HttpStatus.CONFLICT,
            COLLABORATION_ERROR_CODES.KEY_CHANGE_IN_PROGRESS,
            'This workspace already has a key change waiting or running.',
          );
        }
        const reviewers = (await this.holders(repos, workspaceId)).filter((u) => u !== userId);
        // Nobody else can decide: the request waits instead. Chosen here, never by the caller.
        const delayed = reviewers.length === 0;
        await repos.changeRequests.createWorkspaceRequest(
          workspaceId,
          {
            id,
            kind: WORKSPACE_REQUEST_KIND,
            status: 'PENDING_REVIEW',
            title: record.title,
            description: input.reason,
            proposalDigest: proposalDigest({
              kind: WORKSPACE_REQUEST_KIND,
              scopeId: workspaceId,
              items: [],
              payload,
            }),
            summary: { counts: { [WORKSPACE_REQUEST_KIND]: 1 }, keys: [], truncated: false },
            payload,
            requiredApprovals: delayed ? 0 : 1,
            requestedById: userId,
            submittedAt: now,
            expiresAt: new Date(now.getTime() + WORKSPACE_REQUEST_TTL_DAYS * 24 * HOUR_MS),
            executeAfter: delayed
              ? new Date(now.getTime() + WORKSPACE_REQUEST_DELAY_HOURS * HOUR_MS)
              : null,
          },
          [],
        );
        await this.audit(repos, caller, record, 'change_request.created', {
          kind: WORKSPACE_REQUEST_KIND,
          provider: input.provider,
        });
        if (delayed) {
          await this.audit(repos, caller, record, 'change_request.delay_started', {
            hours: WORKSPACE_REQUEST_DELAY_HOURS,
          });
        }
        return reviewers;
      });
      if (others.length > 0) {
        await this.tell(
          record,
          NOTIFICATION_TYPES.reviewRequested,
          'A change of the workspace key needs your decision',
          others,
        );
      }
    } catch (error) {
      await this.handler.discard(record).catch(() => undefined);
      throw error;
    }
    return this.get(caller, id);
  }

  /* --------------------------------------------------------------- deciding */

  async decide(
    caller: WorkspaceCaller,
    id: string,
    decision: 'APPROVED' | 'REJECTED',
    input: ReviewStamp & { comment?: string | undefined },
  ): Promise<WorkspaceChangeRequest> {
    const seen = await this.load(caller, id);
    const userId = caller.principal.userId;
    const outcome = await withTransaction(this.db, async (tx) => {
      const repos = createRepositories(tx);
      await repos.changeRequests.lock(id);
      const record = await repos.changeRequests.getWorkspaceRequest(seen.workspaceId, id);
      if (!record) throw notFound();
      const prelude = reviewPrelude(record, userId, input, new Date());
      if (prelude === 'EXPIRED') {
        await repos.changeRequests.transition(id, ['PENDING_REVIEW'], 'EXPIRED', {
          now: new Date(),
        });
        return 'EXPIRED' as const;
      }
      if (prelude === 'SELF') {
        await this.audit(
          repos,
          caller,
          record,
          'change_request.review_denied',
          { reason: 'self_review' },
          'DENIED',
        );
        return 'SELF' as const;
      }
      // Read again inside the transaction: the permission may be gone since the request arrived.
      if (!(await this.holders(repos, record.workspaceId)).includes(userId)) {
        await this.audit(
          repos,
          caller,
          record,
          'change_request.review_denied',
          { reason: 'not_eligible' },
          'DENIED',
        );
        return 'FORBIDDEN' as const;
      }
      await repos.changeRequests.addDecision({
        workspaceId: record.workspaceId,
        changeRequestId: id,
        reviewerId: userId,
        decision,
        comment: input.comment ?? null,
        revision: record.revision,
        proposalDigest: record.proposalDigest ?? '',
      });
      const now = new Date();
      if (decision === 'REJECTED') {
        await repos.changeRequests.transition(id, ['PENDING_REVIEW'], 'REJECTED', { now });
        await this.audit(repos, caller, record, 'change_request.rejected', {
          revision: record.revision,
        });
        return 'REJECTED' as const;
      }
      // One decision by someone else is what this kind asks for, delayed or not.
      await repos.changeRequests.transition(id, ['PENDING_REVIEW'], 'APPROVED', { now });
      await this.audit(repos, caller, record, 'change_request.approved', {
        revision: record.revision,
        approvals: 1,
        required: 1,
      });
      return 'APPROVED' as const;
    });
    switch (outcome) {
      case 'EXPIRED':
        await this.handler.discard(seen).catch(() => undefined);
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
        throw forbidden();
      case 'REJECTED':
        await this.handler.discard(seen).catch(() => undefined);
        await this.tell(seen, NOTIFICATION_TYPES.changeRejected, 'Your key change was rejected', [
          seen.requestedById,
        ]);
        break;
      case 'APPROVED':
        await this.tell(
          seen,
          NOTIFICATION_TYPES.changeApproved,
          'Your key change was approved and will be carried out',
          [seen.requestedById],
        );
        break;
    }
    return this.get(caller, id);
  }

  /** The proposer, or anyone who may decide, withdraws a request that has not started. */
  async cancel(caller: WorkspaceCaller, id: string): Promise<WorkspaceChangeRequest> {
    const record = await this.load(caller, id);
    const isRequester = record.requestedById === caller.principal.userId;
    if (!isRequester && !this.can(caller, MANAGE)) throw forbidden();
    await withTransaction(this.db, async (tx) => {
      const repos = createRepositories(tx);
      await repos.changeRequests.lock(id);
      const moved = await repos.changeRequests.transition(
        id,
        ['PENDING_REVIEW', 'APPROVED'],
        'CANCELLED',
        { now: new Date() },
      );
      if (!moved) {
        throw fail(
          HttpStatus.CONFLICT,
          COLLABORATION_ERROR_CODES.CHANGE_REQUEST_INVALID_STATE,
          'This request can no longer be cancelled.',
        );
      }
      await this.audit(repos, caller, record, 'change_request.cancelled', {
        revision: record.revision,
      });
    });
    await this.handler.discard(record).catch(() => undefined);
    if (!isRequester) {
      await this.tell(record, NOTIFICATION_TYPES.changeRejected, 'Your key change was cancelled', [
        record.requestedById,
      ]);
    }
    return this.get(caller, id);
  }

  /**
   * A request the sweeper closed (expired, or its execution never reported
   * back): what was stored for it is removed and its proposer is told.
   */
  async closed(
    record: { id: string; workspaceId: string; title: string; requestedById: string },
    type: (typeof NOTIFICATION_TYPES)[keyof typeof NOTIFICATION_TYPES],
    title: string,
  ): Promise<void> {
    await this.handler.discard(record).catch(() => undefined);
    await this.tell(record, type, title, [record.requestedById]);
  }

  /* --------------------------------------------------------------- the worker */

  /**
   * Requests whose delay has passed become approved, by the delay and not by
   * a person. Everything is read again first: still waiting, still the same
   * proposal, and the proposer still allowed to ask for it.
   */
  async releaseDelayed(now: Date, limit: number): Promise<number> {
    let released = 0;
    for (const due of await this.repos.changeRequests.dueDelayed(now, limit)) {
      const result = await withTransaction(this.db, async (tx) => {
        const repos = createRepositories(tx);
        if (!(await repos.changeRequests.tryLock(due.id))) return null;
        const record = await repos.changeRequests.getWorkspaceRequest(due.workspaceId, due.id);
        if (
          record?.status !== 'PENDING_REVIEW' ||
          !record.executeAfter ||
          record.executeAfter > now
        ) {
          return null;
        }
        const payload = record.payload as Prisma.InputJsonObject;
        const digest = proposalDigest({
          kind: WORKSPACE_REQUEST_KIND,
          scopeId: record.workspaceId,
          items: [],
          payload,
        });
        const stillAllowed = (await this.holders(repos, record.workspaceId)).includes(
          record.requestedById,
        );
        if (digest !== record.proposalDigest || !stillAllowed) {
          await repos.changeRequests.transition(due.id, ['PENDING_REVIEW'], 'CANCELLED', { now });
          await this.audit(
            repos,
            null,
            record,
            'change_request.cancelled',
            { reason: stillAllowed ? 'proposal_changed' : 'requester_not_allowed' },
            'FAILURE',
          );
          return { record, released: false };
        }
        await repos.changeRequests.transition(due.id, ['PENDING_REVIEW'], 'APPROVED', { now });
        await this.audit(repos, null, record, 'change_request.delay_elapsed', {
          revision: record.revision,
          hours: WORKSPACE_REQUEST_DELAY_HOURS,
        });
        return { record, released: true };
      });
      if (!result) continue;
      if (result.released) released += 1;
      else await this.handler.discard(result.record).catch(() => undefined);
    }
    return released;
  }

  /** Lets the handler continue work that earlier changes left to finish. */
  async maintain(now: Date): Promise<void> {
    await this.handler.maintain?.(now).catch(() => {
      this.logger.warn('Key change maintenance did not finish this time');
    });
  }

  /** People told once more, an hour before a delayed change runs. */
  async remindDelayed(now: Date, limit: number): Promise<void> {
    const soon = new Date(now.getTime() + HOUR_MS);
    for (const due of await this.repos.changeRequests.dueDelayed(soon, limit)) {
      const record = await this.repos.changeRequests.getWorkspaceRequest(due.workspaceId, due.id);
      if (!record?.executeAfter || record.executeAfter <= now) continue;
      await this.tell(
        record,
        NOTIFICATION_TYPES.reviewRequested,
        'A change of the workspace key runs within the hour unless it is cancelled',
        await this.repos.securityAlerts.holdersOf(record.workspaceId, MANAGE),
        'delay_reminder',
      );
    }
  }

  /**
   * Carries out approved requests. Talking to a key provider happens between
   * two transactions and never inside one; the second writes the change and
   * marks the request applied together, so neither exists without the other.
   */
  async executeApproved(now: Date, limit: number): Promise<number> {
    let applied = 0;
    for (const due of await this.repos.changeRequests.approvedWorkspaceRequests(limit)) {
      const record = await withTransaction(this.db, async (tx) => {
        const repos = createRepositories(tx);
        if (!(await repos.changeRequests.tryLock(due.id))) return null;
        const current = await repos.changeRequests.getWorkspaceRequest(due.workspaceId, due.id);
        if (current?.status !== 'APPROVED') return null;
        if (current.expiresAt && current.expiresAt <= now) return null;
        await repos.changeRequests.transition(due.id, ['APPROVED'], 'EXECUTING', { now });
        await this.audit(repos, null, current, 'change_request.execution_started', {
          revision: current.revision,
        });
        return current;
      });
      if (!record) continue;
      let failure: string | null = null;
      try {
        const prepared = await this.handler.prepare(record);
        await withTransaction(this.db, async (tx) => {
          const repos = createRepositories(tx);
          await repos.changeRequests.lock(record.id);
          const moved = await repos.changeRequests.transition(record.id, ['EXECUTING'], 'APPLIED', {
            now: new Date(),
            appliedById: record.requestedById,
            outcome: { code: null, message: null },
          });
          // Closed meanwhile, for example by the sweeper: the change is not written either.
          if (!moved) throw new Error('The request is no longer being carried out');
          await this.handler.commit(repos, record, prepared);
          await this.audit(repos, null, record, 'encryption.key_change_applied', {
            revision: record.revision,
          });
        });
        applied += 1;
        // The change is durable; what follows it must not undo that by failing.
        await this.handler.applied?.(record).catch(() => {
          this.logger.warn('Follow up work of a workspace key change will be retried');
        });
      } catch (error) {
        failure = error instanceof ApiException ? error.code : 'KEY_CHANGE_FAILED';
        this.logger.warn(`A workspace key change failed (${failure})`);
      }
      if (failure !== null) {
        const code = failure;
        const closed = await withTransaction(this.db, async (tx) => {
          const repos = createRepositories(tx);
          const moved = await repos.changeRequests.transition(record.id, ['EXECUTING'], 'FAILED', {
            now: new Date(),
            outcome: { code, message: 'The key change could not be carried out. Nothing changed.' },
          });
          if (moved) {
            await this.audit(
              repos,
              null,
              record,
              'encryption.key_change_failed',
              { errorCode: code },
              'FAILURE',
            );
          }
          return moved;
        }).catch(() => false);
        await this.handler.discard(record).catch(() => undefined);
        if (closed) {
          await this.tell(
            record,
            NOTIFICATION_TYPES.changeFailed,
            'A workspace key change could not be carried out',
            [record.requestedById],
          );
        }
        continue;
      }
      await this.tell(record, NOTIFICATION_TYPES.changeApplied, 'The workspace key was changed', [
        record.requestedById,
        ...(await this.repos.securityAlerts.holdersOf(record.workspaceId, MANAGE)),
      ]);
    }
    return applied;
  }
}
