import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  type ChangeRequestRecord,
  createAuthorizedEnvironmentScope,
  createAuthorizedProjectScope,
  createRepositories,
  type EnvironmentScope,
  type Repositories,
  type ScopedRoleRecord,
  type TemporaryAccessGrantRecord,
  withTransaction,
  workspaceScopeOf,
} from '@envvault/database';
import {
  COLLABORATION_ERROR_CODES,
  COLLABORATION_LIMITS,
  evaluateProjectAccess,
  type grantTemporaryAccessInputSchema,
  type listTemporaryAccessQuerySchema,
  NOTIFICATION_TYPES,
  PROJECT_ERROR_CODES,
  type requestTemporaryAccessInputSchema,
  type TemporaryAccessGrant,
  type TemporaryAccessList,
  type TemporaryAccessOptions,
} from '@envvault/shared';
import type { z } from 'zod';
import { currentEnvironmentPermissions } from '../auth/current-access.js';
import type { AuthorizedEnvironment, AuthorizedWorkspace } from '../auth/principal.js';
import { ApiException } from '../common/api-exception.js';
import { uuidV7 } from '../common/uuid-v7.js';
import { APP_ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { DatabaseService } from '../database/database.service.js';
import type { ProjectCaller } from '../intelligence/environment-access.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import {
  cannotChangeOwnAccess,
  notFound,
  protectionRequired,
} from '../projects/project.helpers.js';
import { canGrantAccess, loadVisibleEnvironments } from './access.js';
import { proposalDigest } from './proposal.js';

type GrantInput = z.output<typeof grantTemporaryAccessInputSchema>;
type RequestInput = z.output<typeof requestTemporaryAccessInputSchema>;
type ListQuery = z.output<typeof listTemporaryAccessQuerySchema>;

const DAY_MS = 86_400_000;
const SWEEP_BATCH = 100;

const fail = (status: HttpStatus, code: string, message: string) =>
  new ApiException(status, code, message);

interface NewGrant {
  scope: EnvironmentScope;
  workspaceMembershipId: string;
  role: ScopedRoleRecord;
  durationMinutes: number;
  reason: string;
  grantedById: string;
  changeRequestId: string | null;
  now: Date;
}

/**
 * Access that ends by itself. The access is an ordinary environment grant
 * (`access_policies`) with an expiry, evaluated by the same policy as every
 * other grant, so DENY still wins and an expired one is ignored on the next
 * request whether or not the sweep has run. This service adds what a plain
 * grant lacks: a mandatory expiry within the configured maximum, a reason,
 * a way to ask for access, and the history of who held what and until when.
 */
@Injectable()
export class TemporaryAccessService {
  private readonly maxMinutes: number;

  constructor(
    private readonly database: DatabaseService,
    private readonly notifications: NotificationsService,
    @Inject(APP_ENV) env: Env,
  ) {
    this.maxMinutes =
      Math.min(env.TEMPORARY_ACCESS_MAX_HOURS, COLLABORATION_LIMITS.temporaryAccessMaxHours) * 60;
  }

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  private link(workspaceId: string): string {
    return `/workspaces/${workspaceId}/temporary-access`;
  }

  private checkDuration(minutes: number): void {
    if (minutes > this.maxMinutes) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        COLLABORATION_ERROR_CODES.TEMPORARY_ACCESS_TOO_LONG,
        `Temporary access lasts at most ${String(this.maxMinutes / 60)} hours here.`,
      );
    }
  }

  private async role(scope: EnvironmentScope, key: string): Promise<ScopedRoleRecord> {
    const role = await this.repos.roles.findScopedRole(workspaceScopeOf(scope), 'ENVIRONMENT', key);
    if (!role) throw notFound();
    return role;
  }

  private present(
    grant: TemporaryAccessGrantRecord,
    viewer: { userId: string; permissions: ReadonlySet<string> },
    now: Date,
  ): TemporaryAccessGrant {
    const lapsed = grant.status === 'ACTIVE' && grant.expiresAt <= now;
    const orphaned = grant.status === 'ACTIVE' && !lapsed && grant.accessPolicyId === null;
    const status = lapsed ? 'EXPIRED' : orphaned ? 'REVOKED' : grant.status;
    const isRecipient = grant.userId === viewer.userId;
    return {
      id: grant.id,
      status,
      user: grant.user,
      role: { key: grant.roleKey, name: grant.roleName, permissions: grant.permissions },
      project: { id: grant.environment.project.id, name: grant.environment.project.name },
      environment: {
        id: grant.environment.id,
        name: grant.environment.name,
        isProtected: grant.environment.isProtected,
      },
      reason: grant.reason,
      grantedBy: grant.grantedBy,
      changeRequestId: grant.changeRequestId,
      createdAt: grant.createdAt.toISOString(),
      expiresAt: grant.expiresAt.toISOString(),
      revokedAt: grant.revokedAt?.toISOString() ?? null,
      revokedBy: grant.revokedBy,
      remainingSeconds:
        status === 'ACTIVE'
          ? Math.max(0, Math.floor((grant.expiresAt.getTime() - now.getTime()) / 1000))
          : 0,
      viewer: {
        isRecipient,
        canRevoke:
          status === 'ACTIVE' &&
          (isRecipient ||
            canGrantAccess({
              permissions: viewer.permissions,
              isProtected: grant.environment.isProtected,
            })),
      },
    };
  }

  async options(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
  ): Promise<TemporaryAccessOptions> {
    const repos = this.repos;
    const canGrant = canGrantAccess(environment);
    const [detail, roles, members, inherited] = await Promise.all([
      repos.environments.getDetail(environment.scope),
      repos.roles.listScopedRoles(workspaceScopeOf(environment.scope), 'ENVIRONMENT'),
      canGrant ? repos.projectMembers.list(caller.project.scope) : [],
      canGrant ? repos.projectMembers.listInherited(caller.project.scope) : [],
    ]);
    if (!detail) throw notFound();
    const people = new Map(
      [...members, ...inherited].map((m) => [
        m.workspaceMembershipId,
        { workspaceMembershipId: m.workspaceMembershipId, user: m.user },
      ]),
    );
    people.delete(caller.membership.membershipId);
    return {
      environment: {
        id: detail.id,
        name: detail.name,
        isProtected: environment.isProtected,
      },
      roles: roles.map((r) => ({
        key: r.key,
        name: r.name,
        description: r.description,
        permissions: [...r.permissions].sort(),
      })),
      maxDurationMinutes: this.maxMinutes,
      canGrant,
      members: [...people.values()],
    };
  }

  /**
   * Writes the grant and its history row. Refusals are raised before the
   * first write, so a caller inside a larger transaction can catch them and
   * carry on.
   */
  private async insert(repos: Repositories, input: NewGrant): Promise<string> {
    const { scope } = input;
    const project = createAuthorizedProjectScope(scope.workspaceId, scope.projectId);
    const target = await repos.projectMembers.findActiveWorkspaceMember(
      project,
      input.workspaceMembershipId,
    );
    if (!target) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        PROJECT_ERROR_CODES.NOT_WORKSPACE_MEMBER,
        'Only active members of this workspace can receive access',
      );
    }
    const member = await repos.projectMembers.findByWorkspaceMembership(
      project,
      input.workspaceMembershipId,
    );
    const viaWorkspace = evaluateProjectAccess({
      workspacePermissions: target.role.permissions.map((p) => p.permission.key),
      projectRolePermissions: null,
    }).hasAccess;
    if (!member && !viaWorkspace) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        PROJECT_ERROR_CODES.NOT_PROJECT_MEMBER,
        'Add this person to the project before granting environment access',
      );
    }
    if (
      await repos.temporaryAccess.policyExists(scope, input.workspaceMembershipId, input.role.id)
    ) {
      throw fail(
        HttpStatus.CONFLICT,
        COLLABORATION_ERROR_CODES.TEMPORARY_ACCESS_EXISTS,
        'This person already holds this role on this environment.',
      );
    }
    const expiresAt = new Date(input.now.getTime() + input.durationMinutes * 60_000);
    const accessPolicyId = await repos.accessPolicies.create(scope, {
      workspaceMembershipId: input.workspaceMembershipId,
      roleId: input.role.id,
      effect: 'ALLOW',
      expiresAt,
      createdById: input.grantedById,
    });
    const id = uuidV7();
    const ids = {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      environmentId: scope.environmentId,
    };
    await repos.temporaryAccess.create({
      id,
      ...ids,
      userId: target.userId,
      workspaceMembershipId: input.workspaceMembershipId,
      roleKey: input.role.key,
      roleName: input.role.name,
      permissions: [...input.role.permissions].sort(),
      reason: input.reason,
      accessPolicyId,
      changeRequestId: input.changeRequestId,
      grantedById: input.grantedById,
      expiresAt,
    });
    await repos.audit.append({
      ...ids,
      actorUserId: input.grantedById,
      action: 'temporary_access.granted',
      outcome: 'SUCCESS',
      resourceType: 'temporary_access',
      resourceId: id,
      metadata: {
        role: input.role.key,
        userId: target.userId,
        expiresAt: expiresAt.toISOString(),
        durationMinutes: input.durationMinutes,
        ...(input.changeRequestId ? { changeRequestId: input.changeRequestId } : {}),
      },
    });
    return id;
  }

  private async announceGrant(scope: EnvironmentScope, id: string): Promise<void> {
    const grant = await this.repos.temporaryAccess.get(scope.workspaceId, id);
    if (!grant) return;
    await this.notifications.notifyUsers({
      workspaceId: scope.workspaceId,
      type: NOTIFICATION_TYPES.accessGranted,
      title: `You have temporary access to ${grant.environment.name}`,
      body: `${grant.roleName} until ${grant.expiresAt.toISOString()}`,
      link: this.link(scope.workspaceId),
      dedupe: `ta:${id}:granted`,
      users: [grant.userId],
    });
  }

  async grant(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    input: GrantInput,
  ): Promise<TemporaryAccessGrant> {
    if (!environment.permissions.has('access_policy:manage')) {
      throw fail(
        HttpStatus.FORBIDDEN,
        'FORBIDDEN',
        'You do not have permission to perform this action',
      );
    }
    if (environment.isProtected && !environment.permissions.has('environment:protect')) {
      throw protectionRequired();
    }
    if (input.workspaceMembershipId === caller.membership.membershipId) {
      throw cannotChangeOwnAccess();
    }
    this.checkDuration(input.durationMinutes);
    const role = await this.role(environment.scope, input.roleKey);
    const id = await withTransaction(this.database.client, (tx) =>
      this.insert(createRepositories(tx), {
        scope: environment.scope,
        workspaceMembershipId: input.workspaceMembershipId,
        role,
        durationMinutes: input.durationMinutes,
        reason: input.reason,
        grantedById: caller.principal.userId,
        changeRequestId: null,
        now: new Date(),
      }),
    );
    await this.announceGrant(environment.scope, id);
    const grant = await this.repos.temporaryAccess.get(environment.scope.workspaceId, id);
    if (!grant) throw notFound();
    return this.present(
      grant,
      { userId: caller.principal.userId, permissions: environment.permissions },
      new Date(),
    );
  }

  /**
   * Asks for access for oneself. Nothing is granted here: the request waits
   * for someone who could have granted it directly.
   */
  async request(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    input: RequestInput,
  ): Promise<{ changeRequestId: string }> {
    this.checkDuration(input.durationMinutes);
    const scope = environment.scope;
    const repos = this.repos;
    const role = await this.role(scope, input.roleKey);
    if (await repos.temporaryAccess.policyExists(scope, caller.membership.membershipId, role.id)) {
      throw fail(
        HttpStatus.CONFLICT,
        COLLABORATION_ERROR_CODES.TEMPORARY_ACCESS_EXISTS,
        'You already hold this role on this environment.',
      );
    }
    for (const reviewerId of input.reviewerIds) {
      const permissions =
        reviewerId === caller.principal.userId
          ? new Set<string>()
          : await currentEnvironmentPermissions(repos, reviewerId, scope);
      if (!canGrantAccess({ permissions, isProtected: environment.isProtected })) {
        throw fail(
          HttpStatus.UNPROCESSABLE_ENTITY,
          COLLABORATION_ERROR_CODES.REVIEWER_NOT_ELIGIBLE,
          'Choose reviewers who can grant access to this environment.',
        );
      }
    }
    const id = uuidV7();
    const payload = {
      userId: caller.principal.userId,
      workspaceMembershipId: caller.membership.membershipId,
      roleKey: role.key,
      roleName: role.name,
      permissions: [...role.permissions].sort(),
      durationMinutes: input.durationMinutes,
      reason: input.reason,
    };
    const now = new Date();
    const title = `Access request: ${role.name}`;
    await withTransaction(this.database.client, async (tx) => {
      const inTx = createRepositories(tx);
      await inTx.changeRequests.create(
        scope,
        {
          id,
          kind: 'ACCESS_GRANT',
          status: 'PENDING_REVIEW',
          title,
          description: input.reason,
          proposalDigest: proposalDigest({
            kind: 'ACCESS_GRANT',
            environmentId: scope.environmentId,
            items: [],
            payload,
          }),
          summary: { counts: { ACCESS_GRANT: 1 }, keys: [], truncated: false },
          payload,
          requiredApprovals: 1,
          requestedById: caller.principal.userId,
          submittedAt: now,
          expiresAt: new Date(now.getTime() + COLLABORATION_LIMITS.defaultRequestTtlDays * DAY_MS),
        },
        [],
        input.reviewerIds,
      );
      await inTx.audit.append({
        ...scope,
        actorUserId: caller.principal.userId,
        action: 'change_request.created',
        outcome: 'SUCCESS',
        resourceType: 'change_request',
        resourceId: id,
        requestId: caller.requestId,
        metadata: {
          kind: 'ACCESS_GRANT',
          revision: 1,
          role: role.key,
          durationMinutes: input.durationMinutes,
        },
      });
    });
    const event = {
      scope,
      title: 'Someone asked for temporary access',
      body: title,
      path: `change-requests/${id}`,
    };
    await (input.reviewerIds.length > 0
      ? this.notifications.notify({
          ...event,
          type: NOTIFICATION_TYPES.reviewAssigned,
          dedupe: `cr:${id}:assigned:1`,
          users: input.reviewerIds,
        })
      : this.notifications.notify({
          ...event,
          type: NOTIFICATION_TYPES.reviewRequested,
          dedupe: `cr:${id}:review:1`,
          audience: { permission: 'access_policy:manage', environmentId: scope.environmentId },
          exclude: [caller.principal.userId],
        }));
    return { changeRequestId: id };
  }

  /**
   * Grants what an approved access request asked for, inside the approving
   * transaction. Returns false when it can no longer be granted (the person
   * left, already holds the role, the role is gone); the request is then
   * closed as FAILED with the reason.
   */
  async execute(
    repos: Repositories,
    approver: ProjectCaller,
    record: ChangeRequestRecord,
    now: Date,
  ): Promise<boolean> {
    const payload = record.payload as {
      workspaceMembershipId: string;
      roleKey: string;
      durationMinutes: number;
      reason: string;
    };
    const scope = createAuthorizedEnvironmentScope(
      record.workspaceId,
      record.projectId,
      record.environmentId,
    );
    await repos.changeRequests.transition(record.id, ['APPROVED'], 'EXECUTING', { now });
    const event = {
      workspaceId: record.workspaceId,
      projectId: record.projectId,
      environmentId: record.environmentId,
      actorUserId: approver.principal.userId,
      resourceType: 'change_request',
      resourceId: record.id,
      requestId: approver.requestId,
    };
    try {
      this.checkDuration(payload.durationMinutes);
      const role = await repos.roles.findScopedRole(
        workspaceScopeOf(scope),
        'ENVIRONMENT',
        payload.roleKey,
      );
      if (!role) throw notFound();
      const grantId = await this.insert(repos, {
        scope,
        workspaceMembershipId: payload.workspaceMembershipId,
        role,
        durationMinutes: payload.durationMinutes,
        reason: payload.reason,
        grantedById: approver.principal.userId,
        changeRequestId: record.id,
        now,
      });
      await repos.changeRequests.transition(record.id, ['EXECUTING'], 'APPLIED', {
        now,
        appliedById: approver.principal.userId,
        outcome: { code: null, message: null, applied: 1, conflicts: [] },
      });
      await repos.audit.append({
        ...event,
        action: 'change_request.applied',
        outcome: 'SUCCESS',
        metadata: { revision: record.revision, temporaryAccessId: grantId },
      });
      return true;
    } catch (error) {
      if (!(error instanceof ApiException)) throw error;
      await repos.changeRequests.transition(record.id, ['EXECUTING'], 'FAILED', {
        now,
        outcome: { code: error.code, message: error.message, applied: 0, conflicts: [] },
      });
      await repos.audit.append({
        ...event,
        action: 'change_request.failed',
        outcome: 'FAILURE',
        metadata: { revision: record.revision, errorCode: error.code },
      });
      return false;
    }
  }

  async revoke(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    grantId: string,
  ): Promise<void> {
    const scope = environment.scope;
    const grant = await this.repos.temporaryAccess.get(scope.workspaceId, grantId);
    if (grant?.environmentId !== scope.environmentId) throw notFound();
    const own = grant.userId === caller.principal.userId;
    // Giving up one's own access is always allowed; taking someone's is a grant decision.
    if (!own && !canGrantAccess(environment)) {
      throw environment.permissions.has('access_policy:manage')
        ? protectionRequired()
        : fail(
            HttpStatus.FORBIDDEN,
            'FORBIDDEN',
            'You do not have permission to perform this action',
          );
    }
    const now = new Date();
    await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      if (
        grant.expiresAt <= now ||
        !(await repos.temporaryAccess.close(grantId, 'REVOKED', now, caller.principal.userId))
      ) {
        throw fail(
          HttpStatus.CONFLICT,
          COLLABORATION_ERROR_CODES.TEMPORARY_ACCESS_NOT_ACTIVE,
          'This access already ended.',
        );
      }
      if (grant.accessPolicyId) await repos.temporaryAccess.removePolicy(grant.accessPolicyId);
      await repos.audit.append({
        ...scope,
        actorUserId: caller.principal.userId,
        action: 'temporary_access.revoked',
        outcome: 'SUCCESS',
        resourceType: 'temporary_access',
        resourceId: grantId,
        requestId: caller.requestId,
        metadata: { role: grant.roleKey, userId: grant.userId, own },
      });
    });
    if (!own) {
      await this.notifications.notifyUsers({
        workspaceId: scope.workspaceId,
        type: NOTIFICATION_TYPES.accessRevoked,
        title: `Your temporary access to ${grant.environment.name} was revoked`,
        body: grant.roleName,
        link: this.link(scope.workspaceId),
        dedupe: `ta:${grantId}:revoked`,
        users: [grant.userId],
      });
    }
  }

  /** Grants across the workspace: all of them where the caller manages access, otherwise their own. */
  async list(
    workspace: AuthorizedWorkspace,
    userId: string,
    query: ListQuery,
  ): Promise<TemporaryAccessList> {
    const repos = this.repos;
    const visible = await loadVisibleEnvironments(repos, workspace.membership);
    const now = new Date();
    const { items, total } = await repos.temporaryAccess.list({
      workspaceId: workspace.scope.workspaceId,
      userId,
      managedEnvironmentIds: [...visible.values()]
        .filter((e) => canGrantAccess(e))
        .map((e) => e.environmentId),
      status: query.status,
      projectId: query.projectId,
      environmentId: query.environmentId,
      now,
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    });
    return {
      items: items.map((grant) =>
        this.present(
          grant,
          { userId, permissions: visible.get(grant.environmentId)?.permissions ?? new Set() },
          now,
        ),
      ),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  /**
   * Housekeeping, not enforcement: removes grants that already stopped
   * counting, closes their history rows and tells the people concerned.
   */
  async sweep(now: Date): Promise<void> {
    const repos = this.repos;
    for (const grant of await repos.temporaryAccess.due(now, SWEEP_BATCH)) {
      const closed = await withTransaction(this.database.client, async (tx) => {
        const inTx = createRepositories(tx);
        if (!(await inTx.temporaryAccess.close(grant.id, 'EXPIRED', now, null))) return false;
        if (grant.accessPolicyId) await inTx.temporaryAccess.removePolicy(grant.accessPolicyId);
        await inTx.audit.appendSystem({
          workspaceId: grant.workspaceId,
          projectId: grant.projectId,
          environmentId: grant.environmentId,
          action: 'temporary_access.expired',
          outcome: 'SUCCESS',
          resourceType: 'temporary_access',
          resourceId: grant.id,
          metadata: { role: grant.roleKey, userId: grant.userId },
        });
        return true;
      });
      if (!closed) continue;
      await this.notifications.notifyUsers({
        workspaceId: grant.workspaceId,
        type: NOTIFICATION_TYPES.accessExpired,
        title: `Your temporary access to ${grant.environment.name} ended`,
        body: grant.roleName,
        link: this.link(grant.workspaceId),
        dedupe: `ta:${grant.id}:expired`,
        users: [grant.userId],
      });
    }
    for (const grant of await repos.temporaryAccess.orphaned(SWEEP_BATCH)) {
      await repos.temporaryAccess.close(grant.id, 'REVOKED', now, null);
    }
    const soon = new Date(
      now.getTime() + COLLABORATION_LIMITS.temporaryAccessExpiringMinutes * 60_000,
    );
    for (const grant of await repos.temporaryAccess.expiringSoon(now, soon, SWEEP_BATCH)) {
      await repos.temporaryAccess.markExpiringNotified(grant.id, now);
      // A grant shorter than the notice period would be announced as ending the moment it starts.
      if (
        grant.expiresAt.getTime() - grant.createdAt.getTime() <=
        COLLABORATION_LIMITS.temporaryAccessExpiringMinutes * 60_000
      ) {
        continue;
      }
      await this.notifications.notifyUsers({
        workspaceId: grant.workspaceId,
        type: NOTIFICATION_TYPES.accessExpiring,
        title: `Your temporary access to ${grant.environment.name} ends soon`,
        body: `${grant.roleName} until ${grant.expiresAt.toISOString()}`,
        link: this.link(grant.workspaceId),
        dedupe: `ta:${grant.id}:expiring`,
        users: [grant.userId],
      });
    }
  }
}
