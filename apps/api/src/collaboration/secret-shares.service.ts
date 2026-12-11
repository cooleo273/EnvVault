import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import {
  createAuthorizedEnvironmentScope,
  createRepositories,
  type Repositories,
  type SecretShareRecord,
  withTransaction,
  workspaceScopeOf,
} from '@envvault/database';
import {
  AUTH_ERROR_CODES,
  COLLABORATION_ERROR_CODES,
  COLLABORATION_LIMITS,
  type CreatedSecretShare,
  type createSecretShareInputSchema,
  type listSecretSharesQuerySchema,
  NOTIFICATION_TYPES,
  type ReceivedShareList,
  type RetrievedShare,
  SECRET_ERROR_CODES,
  type SecretShare,
  type SecretShareDetail,
  type SecretShareList,
  type ShareLinkStatus,
  type ShareRecipientOptions,
} from '@envvault/shared';
import { createHash, randomBytes } from 'node:crypto';
import type { z } from 'zod';
import { currentEnvironmentPermissions } from '../auth/current-access.js';
import { ApiException } from '../common/api-exception.js';
import { uuidV7 } from '../common/uuid-v7.js';
import { DatabaseService } from '../database/database.service.js';
import { SecretEncryptionService } from '../encryption/secret-encryption.service.js';
import type { ProjectCaller } from '../intelligence/environment-access.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SensitiveRateLimiter } from '../rate-limit/sensitive-rate-limiter.js';
import {
  SecretAuthorizationService,
  type SecretRequestContext,
} from '../secrets/secret-authorization.service.js';
import { envelopeFromRow } from '../secrets/secret-envelope.js';
import {
  auditUnavailable,
  cryptoFailure,
  errorLabel,
  notFound,
  SecretVault,
} from '../secrets/secret-vault.service.js';

type CreateInput = z.output<typeof createSecretShareInputSchema>;
type ListQuery = z.output<typeof listSecretSharesQuerySchema>;

const DAY_MS = 86_400_000;
const RECEIVED_LIMIT = 50;
const ACCESS_HISTORY = 100;
/** Refusals recorded per share; past this a flood adds nothing new. */
const REFUSALS_RECORDED = 20;
const SWEEP_BATCH = 100;
const PURGE_AFTER_DAYS = 90;

/** Who is opening a share, as far as the request tells. */
export interface ShareVisitor {
  userId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string | null;
}

const fail = (status: HttpStatus, code: string, message: string) =>
  new ApiException(status, code, message);

/** One answer for every share that cannot be opened, whatever the reason. */
function unavailable(): ApiException {
  return fail(
    HttpStatus.NOT_FOUND,
    COLLABORATION_ERROR_CODES.SHARE_NOT_AVAILABLE,
    'This share is not available. It may have expired, been revoked or already been opened.',
  );
}

function tokenDigest(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

function statusOf(share: SecretShareRecord, now: Date): SecretShare['status'] {
  if (share.revokedAt) return 'REVOKED';
  if (share.retrievalCount >= share.maxRetrievals) return 'EXHAUSTED';
  if (share.expiresAt <= now) return 'EXPIRED';
  return 'ACTIVE';
}

/**
 * Expiring shares of one secret version.
 *
 * A share row is a pointer with limits: it never holds the value, and for a
 * link it holds only the SHA-256 of the token, which leaves the server once,
 * in the response that creates it. The value is decrypted at retrieval, from
 * the version the share points at, and only after one retrieval was taken
 * from the count in a single conditional UPDATE, so two requests cannot both
 * take the last one. A share gives its recipient that one value and nothing
 * else, and it stops working the moment its creator loses the right to read
 * or share the secret.
 */
@Injectable()
export class SecretSharesService {
  private readonly logger = new Logger(SecretSharesService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly vault: SecretVault,
    private readonly authorization: SecretAuthorizationService,
    private readonly encryption: SecretEncryptionService,
    private readonly limiter: SensitiveRateLimiter,
    private readonly notifications: NotificationsService,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  private present(
    share: SecretShareRecord,
    viewer: { userId: string; permissions: ReadonlySet<string> },
    now: Date,
  ): SecretShare {
    const status = statusOf(share, now);
    return {
      id: share.id,
      mode: share.mode,
      status,
      secret: { id: share.secret.id, key: share.secret.key },
      environmentId: share.environmentId,
      version: share.version.versionNumber,
      recipient: share.recipient,
      requireAuthentication: share.requireAuthentication,
      maxRetrievals: share.maxRetrievals,
      retrievalCount: share.retrievalCount,
      note: share.note,
      createdBy: share.createdBy,
      createdAt: share.createdAt.toISOString(),
      expiresAt: share.expiresAt.toISOString(),
      revokedAt: share.revokedAt?.toISOString() ?? null,
      lastRetrievedAt: share.lastRetrievedAt?.toISOString() ?? null,
      viewer: {
        canRevoke:
          status === 'ACTIVE' &&
          (share.createdById === viewer.userId || viewer.permissions.has('access_policy:manage')),
      },
    };
  }

  private viewer(ctx: SecretRequestContext) {
    return { userId: ctx.principal.userId, permissions: ctx.environment.permissions };
  }

  async create(
    ctx: SecretRequestContext,
    secretId: string,
    input: CreateInput,
  ): Promise<CreatedSecretShare> {
    const scope = ctx.environment.scope;
    const repos = this.repos;
    const record = await repos.secrets.get(scope, secretId);
    if (!record || record.deletedAt) throw notFound();
    await this.authorization.require(ctx, 'secret:read', 'secret.shared', secretId);
    await this.authorization.require(ctx, 'secret:share', 'secret.shared', secretId);
    await this.authorization.requireStepUpIfProtected(ctx, secretId, 'secret.shared');
    const anonymous = input.mode === 'LINK' && !input.requireAuthentication;
    if (anonymous) {
      if (!input.confirmAnonymous) {
        throw fail(
          HttpStatus.UNPROCESSABLE_ENTITY,
          COLLABORATION_ERROR_CODES.SHARE_CONFIRMATION_REQUIRED,
          'Anyone holding this link can read the value without signing in. Confirm that this is intended.',
        );
      }
      // A bearer link to a value is the riskiest thing a share can be.
      if (!(await repos.authState.findActiveStepUpExpiry(ctx.principal.userId))) {
        throw fail(
          HttpStatus.FORBIDDEN,
          AUTH_ERROR_CODES.STEP_UP_REQUIRED,
          'Confirm your password to create a link that works without signing in',
        );
      }
    }
    await this.limiter.consume({ userId: ctx.principal.userId, action: 'share-create' });

    const version = input.versionId
      ? await repos.secrets.version(scope, secretId, input.versionId)
      : await repos.secrets.currentVersion(scope, secretId);
    if (!version) {
      if (input.versionId) throw notFound();
      throw fail(
        HttpStatus.CONFLICT,
        SECRET_ERROR_CODES.SECRET_VALUE_NOT_SET,
        'This variable has no value yet',
      );
    }
    let recipientUserId: string | null = null;
    if (input.mode === 'RECIPIENT') {
      const member = input.recipientMembershipId
        ? await repos.memberships.findMember(workspaceScopeOf(scope), input.recipientMembershipId)
        : null;
      if (!member || member.userId === ctx.principal.userId) {
        throw fail(
          HttpStatus.UNPROCESSABLE_ENTITY,
          COLLABORATION_ERROR_CODES.SHARE_RECIPIENT_REQUIRED,
          'Choose another active member of this workspace as the recipient.',
        );
      }
      recipientUserId = member.userId;
    }
    const token =
      input.mode === 'LINK'
        ? `${COLLABORATION_LIMITS.shareTokenPrefix}${randomBytes(32).toString('base64url')}`
        : null;
    const id = uuidV7();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + input.expiresInMinutes * 60_000);
    await this.vault.write(null, () =>
      withTransaction(this.database.client, async (tx) => {
        const inTx = createRepositories(tx);
        await this.authorization.recheck(
          ctx,
          inTx,
          ['secret:read', 'secret:share'],
          'secret.shared',
        );
        await inTx.secretShares.create(scope, {
          id,
          secretId,
          secretVersionId: version.versionId,
          mode: input.mode,
          tokenDigest: token ? tokenDigest(token) : null,
          recipientUserId,
          requireAuthentication: input.requireAuthentication,
          maxRetrievals: input.maxRetrievals,
          note: input.note ?? null,
          createdById: ctx.principal.userId,
          expiresAt,
        });
        await this.vault.audit(inTx, ctx, 'secret.shared', secretId, {
          shareId: id,
          key: record.key,
          version: version.versionNumber,
          mode: input.mode,
          anonymous,
          maxRetrievals: input.maxRetrievals,
          expiresAt: expiresAt.toISOString(),
          recipientUserId,
        });
      }),
    );
    if (recipientUserId) {
      await this.notifications.notifyUsers({
        workspaceId: scope.workspaceId,
        type: NOTIFICATION_TYPES.secretShared,
        title: 'A secret value was shared with you',
        body: `${record.key}, available until ${expiresAt.toISOString()}`,
        link: '/shares',
        dedupe: `share:${id}:created`,
        users: [recipientUserId],
      });
    }
    const share = await repos.secretShares.get(scope, id);
    if (!share) throw notFound();
    return {
      ...this.present(share, this.viewer(ctx), now),
      token,
      // The token rides in the fragment, which browsers never send to a server.
      path: token ? `/share#${token}` : '/shares',
    };
  }

  /** People of the project, as candidates for a named share. */
  async recipients(caller: ProjectCaller): Promise<ShareRecipientOptions> {
    const repos = this.repos;
    const [members, inherited] = await Promise.all([
      repos.projectMembers.list(caller.project.scope),
      repos.projectMembers.listInherited(caller.project.scope),
    ]);
    const people = new Map(
      [...members, ...inherited].map((m) => [
        m.workspaceMembershipId,
        { workspaceMembershipId: m.workspaceMembershipId, user: m.user },
      ]),
    );
    people.delete(caller.membership.membershipId);
    return { items: [...people.values()] };
  }

  /** Everyone's shares for whoever manages access here; otherwise the caller's own. */
  async list(ctx: SecretRequestContext, query: ListQuery): Promise<SecretShareList> {
    const now = new Date();
    const { items, total } = await this.repos.secretShares.list(ctx.environment.scope, {
      status: query.status,
      secretId: query.secretId,
      createdById: ctx.environment.permissions.has('access_policy:manage')
        ? null
        : ctx.principal.userId,
      now,
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    });
    return {
      items: items.map((share) => this.present(share, this.viewer(ctx), now)),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  private async owned(ctx: SecretRequestContext, shareId: string): Promise<SecretShareRecord> {
    const share = await this.repos.secretShares.get(ctx.environment.scope, shareId);
    if (
      !share ||
      (share.createdById !== ctx.principal.userId &&
        !ctx.environment.permissions.has('access_policy:manage'))
    ) {
      throw notFound();
    }
    return share;
  }

  async get(ctx: SecretRequestContext, shareId: string): Promise<SecretShareDetail> {
    const share = await this.owned(ctx, shareId);
    const accesses = await this.repos.secretShares.accesses(shareId, ACCESS_HISTORY);
    return {
      ...this.present(share, this.viewer(ctx), new Date()),
      accesses: accesses.map((a) => ({
        id: a.id,
        outcome: a.outcome === 'RETRIEVED' ? ('RETRIEVED' as const) : ('REFUSED' as const),
        reason: a.reason,
        user: a.user,
        createdAt: a.createdAt.toISOString(),
      })),
    };
  }

  async revoke(ctx: SecretRequestContext, shareId: string): Promise<void> {
    const share = await this.owned(ctx, shareId);
    await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      // Revoking twice changes nothing and is not an error.
      if (!(await repos.secretShares.revoke(shareId, ctx.principal.userId, new Date()))) return;
      await this.vault.audit(repos, ctx, 'secret.share_revoked', share.secretId, {
        shareId,
        key: share.secret.key,
        retrievals: share.retrievalCount,
      });
    });
  }

  async received(userId: string): Promise<ReceivedShareList> {
    const now = new Date();
    const shares = await this.repos.secretShares.received(
      userId,
      new Date(now.getTime() - 7 * DAY_MS),
      RECEIVED_LIMIT,
    );
    return {
      items: shares.map((share) => ({
        id: share.id,
        status: statusOf(share, now),
        secretKey: share.secret.key,
        workspace: {
          id: share.environment.project.workspace.id,
          name: share.environment.project.workspace.name,
        },
        sharedBy: share.createdBy,
        note: share.note,
        createdAt: share.createdAt.toISOString(),
        expiresAt: share.expiresAt.toISOString(),
        remainingRetrievals:
          statusOf(share, now) === 'ACTIVE' ? share.maxRetrievals - share.retrievalCount : 0,
      })),
    };
  }

  private async refuse(
    share: SecretShareRecord,
    visitor: ShareVisitor,
    reason: string,
  ): Promise<never> {
    try {
      const repos = this.repos;
      if ((await repos.secretShares.refusals(share.id)) < REFUSALS_RECORDED) {
        await repos.secretShares.recordAccess({
          workspaceId: share.workspaceId,
          shareId: share.id,
          outcome: 'REFUSED',
          reason,
          userId: visitor.userId,
          ipAddress: visitor.ipAddress,
          userAgent: visitor.userAgent,
        });
      }
    } catch (error) {
      this.logger.warn(`Could not record a refused share retrieval (${errorLabel(error)})`);
    }
    throw unavailable();
  }

  /** Why a share cannot be opened right now, or null when it can. */
  private async blocked(share: SecretShareRecord, now: Date): Promise<string | null> {
    const status = statusOf(share, now);
    if (status !== 'ACTIVE') return status;
    const environment = share.environment;
    if (
      share.secret.deletedAt ||
      environment.deletedAt ||
      environment.status !== 'ACTIVE' ||
      environment.project.deletedAt ||
      environment.project.status !== 'ACTIVE' ||
      environment.project.workspace.deletedAt ||
      environment.project.workspace.archivedAt
    ) {
      return 'SOURCE_UNAVAILABLE';
    }
    if (!share.createdById) return 'CREATOR_REMOVED';
    const permissions = await currentEnvironmentPermissions(this.repos, share.createdById, share);
    if (!permissions.has('secret:read') || !permissions.has('secret:share')) {
      return 'CREATOR_ACCESS_REVOKED';
    }
    return null;
  }

  /**
   * Decrypts first and takes the retrieval last: a value that cannot be
   * decrypted does not cost a retrieval, and the count, the history row and
   * the audit event commit together or not at all. The plaintext exists only
   * in this call and its response.
   */
  private async open(share: SecretShareRecord, visitor: ShareVisitor): Promise<RetrievedShare> {
    const now = new Date();
    const reason = await this.blocked(share, now);
    if (reason) return this.refuse(share, visitor, reason);
    const stored = await this.repos.secretShares.storedVersion(share);
    if (!stored) return this.refuse(share, visitor, 'SOURCE_UNAVAILABLE');
    const scope = createAuthorizedEnvironmentScope(
      share.workspaceId,
      share.projectId,
      share.environmentId,
    );
    const event = {
      workspaceId: share.workspaceId,
      projectId: share.projectId,
      environmentId: share.environmentId,
      resourceType: 'secret',
      resourceId: share.secretId,
      requestId: visitor.requestId,
    };
    let value: string;
    try {
      value = await this.encryption.decryptSecret(envelopeFromRow(stored), {
        workspaceId: scope.workspaceId.toLowerCase(),
        projectId: scope.projectId.toLowerCase(),
        environmentId: scope.environmentId.toLowerCase(),
        secretId: share.secretId.toLowerCase(),
        secretVersionId: stored.versionId.toLowerCase(),
      });
    } catch (error) {
      await this.repos.audit
        .appendSystem({
          ...event,
          action: 'secret.decryption_failed',
          outcome: 'FAILURE',
          metadata: { shareId: share.id, attempted: 'secret.share_retrieved' },
        })
        .catch(() => undefined);
      throw cryptoFailure(error);
    }
    let taken: { retrievalCount: number } | null;
    try {
      taken = await withTransaction(this.database.client, async (tx) => {
        const repos = createRepositories(tx);
        const consumed = await repos.secretShares.consume(share.id, now);
        if (!consumed) return null;
        await repos.secretShares.recordAccess({
          workspaceId: share.workspaceId,
          shareId: share.id,
          outcome: 'RETRIEVED',
          reason: null,
          userId: visitor.userId,
          ipAddress: visitor.ipAddress,
          userAgent: visitor.userAgent,
        });
        const metadata = {
          shareId: share.id,
          key: share.secret.key,
          version: stored.versionNumber,
          mode: share.mode,
          anonymous: visitor.userId === null,
          retrieval: consumed.retrievalCount,
          of: share.maxRetrievals,
        };
        const action = 'secret.share_retrieved';
        await (visitor.userId
          ? repos.audit.append({
              ...event,
              actorUserId: visitor.userId,
              action,
              outcome: 'SUCCESS',
              metadata,
            })
          : repos.audit.appendSystem({ ...event, action, outcome: 'SUCCESS', metadata }));
        return consumed;
      });
    } catch (error) {
      this.logger.error(
        `Share withheld: the retrieval could not be recorded (${errorLabel(error)})`,
      );
      throw auditUnavailable();
    }
    if (!taken) return this.refuse(share, visitor, 'EXHAUSTED');
    await this.notifications.notify({
      scope: share,
      type: NOTIFICATION_TYPES.shareRetrieved,
      title: 'A value you shared was opened',
      body: `${share.secret.key}, retrieval ${String(taken.retrievalCount)} of ${String(share.maxRetrievals)}`,
      path: `environments/${share.environmentId}/shares`,
      dedupe: `share:${share.id}:retrieved:${String(taken.retrievalCount)}`,
      users: [share.createdById],
    });
    return {
      shareId: share.id,
      key: share.secret.key,
      type: share.secret.type,
      version: stored.versionNumber,
      value,
      remainingRetrievals: share.maxRetrievals - taken.retrievalCount,
      expiresAt: share.expiresAt.toISOString(),
    };
  }

  /** The named recipient opens their share. Anyone else gets the answer of a missing share. */
  async retrieveAsRecipient(shareId: string, visitor: ShareVisitor): Promise<RetrievedShare> {
    const share = await this.repos.secretShares.byId(shareId);
    if (share?.mode !== 'RECIPIENT' || !visitor.userId) throw unavailable();
    if (share.recipientUserId !== visitor.userId) throw unavailable();
    await this.limiter.consume({
      userId: visitor.userId,
      action: 'share-retrieve',
      resourceId: share.id,
    });
    if (!(await this.repos.memberships.findActiveMembership(share.workspaceId, visitor.userId))) {
      return this.refuse(share, visitor, 'RECIPIENT_NOT_MEMBER');
    }
    return this.open(share, visitor);
  }

  private async byToken(token: string): Promise<SecretShareRecord> {
    const share = await this.repos.secretShares.byTokenDigest(tokenDigest(token));
    if (share?.mode !== 'LINK') throw unavailable();
    return share;
  }

  /** What a link is, before anything is revealed. Says nothing about what it points at. */
  async inspect(token: string): Promise<ShareLinkStatus> {
    const share = await this.byToken(token);
    if (statusOf(share, new Date()) !== 'ACTIVE') throw unavailable();
    return {
      requiresAuthentication: share.requireAuthentication,
      expiresAt: share.expiresAt.toISOString(),
      remainingRetrievals: share.maxRetrievals - share.retrievalCount,
    };
  }

  async retrieveByLink(token: string, visitor: ShareVisitor): Promise<RetrievedShare> {
    const share = await this.byToken(token);
    if (share.requireAuthentication) {
      if (!visitor.userId) {
        if (statusOf(share, new Date()) !== 'ACTIVE') throw unavailable();
        throw fail(
          HttpStatus.UNAUTHORIZED,
          COLLABORATION_ERROR_CODES.SHARE_AUTHENTICATION_REQUIRED,
          'Sign in to open this share.',
        );
      }
      await this.limiter.consume({
        userId: visitor.userId,
        action: 'share-retrieve',
        resourceId: share.id,
      });
      if (!(await this.repos.memberships.findActiveMembership(share.workspaceId, visitor.userId))) {
        return this.refuse(share, visitor, 'NOT_A_MEMBER');
      }
    }
    return this.open(share, visitor);
  }

  /** Tells creators about shares that ran out of time unopened, and drops old rows. */
  async sweep(now: Date): Promise<void> {
    const repos = this.repos;
    for (const share of await repos.secretShares.expiredUnnotified(now, SWEEP_BATCH)) {
      await repos.secretShares.markExpiredNotified(share.id, now);
      if (share.retrievalCount > 0) continue;
      await this.notifications.notify({
        scope: share,
        type: NOTIFICATION_TYPES.shareExpired,
        title: 'A share expired without being opened',
        body: share.secret.key,
        path: `environments/${share.environmentId}/shares`,
        dedupe: `share:${share.id}:expired`,
        users: [share.createdById],
      });
    }
    await repos.secretShares.purgeOlderThan(
      new Date(now.getTime() - PURGE_AFTER_DAYS * DAY_MS),
      SWEEP_BATCH,
    );
  }
}
