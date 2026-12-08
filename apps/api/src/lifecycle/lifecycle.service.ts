import { HttpStatus, Injectable } from '@nestjs/common';
import {
  createAuthorizedEnvironmentScope,
  createRepositories,
  type LifecycleDefaultsRecord,
  type LifecycleFilter,
  type LifecyclePolicyRecord,
  type LifecycleRow,
  type Repositories,
  workspaceScopeOf,
} from '@envvault/database';
import {
  LIFECYCLE_DEFAULTS,
  LIFECYCLE_ERROR_CODES,
  type LifecycleDefaults,
  type lifecycleDefaultsInputSchema,
  type LifecycleEntry,
  type LifecycleList,
  type lifecyclePolicyInputSchema,
  type lifecycleQuerySchema,
  type LifecycleSummary,
  nextRotationAfter,
  type RotationProviderList,
  type VerificationResult,
} from '@envvault/shared';
import type { z } from 'zod';
import type { AuthorizedEnvironment, AuthorizedWorkspace } from '../auth/principal.js';
import { loadVisibleEnvironments } from '../collaboration/access.js';
import { DatabaseService } from '../database/database.service.js';
import type { ProjectCaller } from '../intelligence/environment-access.service.js';
import { SensitiveRateLimiter } from '../rate-limit/sensitive-rate-limiter.js';
import { SecretAuthorizationService } from '../secrets/secret-authorization.service.js';
import { SecretVault } from '../secrets/secret-vault.service.js';
import {
  fail,
  forbidden,
  notFound,
  presentDefaults,
  presentEntry,
  type Standing,
} from './present.js';
import type { ProviderContext } from './providers/provider.js';
import { RotationProviders } from './providers/registry.js';
import { SecurityAlertsService } from './security-alerts.service.js';

type PolicyInput = z.output<typeof lifecyclePolicyInputSchema>;
type Query = z.output<typeof lifecycleQuerySchema>;
const DAY_MS = 86_400_000;
const UPCOMING_DAYS = 7;

function standingOf(caller: ProjectCaller, environment: AuthorizedEnvironment): Standing {
  return {
    isProtected: environment.isProtected,
    requiredApprovals: environment.requiredApprovals,
    permissions: environment.permissions,
    projectPermissions: caller.project.permissions,
  };
}

/**
 * Lifecycle policies and the views over them.
 *
 * A policy is metadata about a credential: who owns it, when its issuer says
 * it ends, how often it should be replaced and how. Nothing here reads a
 * value except `verify`, which hands the current one to the credential's own
 * provider and returns a status. An expiry is recorded only when a person or
 * a provider states it; no code path derives one from a creation date.
 */
@Injectable()
export class LifecycleService {
  constructor(
    private readonly database: DatabaseService,
    private readonly providers: RotationProviders,
    private readonly vault: SecretVault,
    private readonly authorization: SecretAuthorizationService,
    private readonly limiter: SensitiveRateLimiter,
    private readonly alerts: SecurityAlertsService,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  providerList(): RotationProviderList {
    return { items: this.providers.list() };
  }

  private async present(
    repos: Repositories,
    workspaceId: string,
    rows: LifecycleRow[],
    standingFor: (environmentId: string) => Standing | undefined,
  ): Promise<LifecycleEntry[]> {
    const policies = new Map<string, LifecyclePolicyRecord>(
      (
        await repos.lifecycle.policiesFor(
          workspaceId,
          rows.map((r) => r.secretId),
        )
      ).map((p) => [p.secretId, p]),
    );
    const defaults = await repos.lifecycle.defaultsFor([
      ...new Set(rows.map((r) => r.environmentId)),
    ]);
    const users = new Map(
      (
        await repos.lifecycle.users([
          ...new Set([...policies.values()].flatMap((p) => p.notifyUserIds)),
        ])
      ).map((u) => [u.id, u]),
    );
    return rows.flatMap((row) => {
      const standing = standingFor(row.environmentId);
      if (!standing) return [];
      return [
        presentEntry(
          row,
          policies.get(row.secretId) ?? null,
          defaults.get(row.environmentId) ?? null,
          standing,
          users,
        ),
      ];
    });
  }

  private filter(query: Query, environmentIds: string[]): LifecycleFilter {
    return {
      environmentIds,
      projectId: query.projectId,
      environmentId: query.environmentId,
      ownerUserId: query.ownerUserId,
      provider: query.provider,
      status: query.status,
      expiresBefore: query.expiresBefore ? new Date(query.expiresBefore) : undefined,
      expiresAfter: query.expiresAfter ? new Date(query.expiresAfter) : undefined,
      q: query.q,
      managedOnly: query.managedOnly,
    };
  }

  /** Every credential the caller can list, across the workspace. */
  async list(workspace: AuthorizedWorkspace, query: Query): Promise<LifecycleList> {
    const repos = this.repos;
    const visible = await loadVisibleEnvironments(repos, workspace.membership);
    const listable = [...visible.values()].filter((e) => e.permissions.has('secret:list'));
    const { items, total } = await repos.lifecycle.entries(
      workspace.scope,
      this.filter(
        query,
        listable.map((e) => e.environmentId),
      ),
      { skip: (query.page - 1) * query.pageSize, take: query.pageSize },
      new Date(),
    );
    return {
      items: await this.present(repos, workspace.scope.workspaceId, items, (id) => visible.get(id)),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  async listEnvironment(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    query: Query,
  ): Promise<LifecycleList> {
    const repos = this.repos;
    const { items, total } = await repos.lifecycle.entries(
      workspaceScopeOf(environment.scope),
      this.filter(query, [environment.scope.environmentId]),
      { skip: (query.page - 1) * query.pageSize, take: query.pageSize },
      new Date(),
    );
    const standing = standingOf(caller, environment);
    return {
      items: await this.present(repos, environment.scope.workspaceId, items, () => standing),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  /** Counted over the environments the caller can list, so no number hints at a hidden one. */
  async summary(workspace: AuthorizedWorkspace): Promise<LifecycleSummary> {
    const repos = this.repos;
    const now = new Date();
    const visible = await loadVisibleEnvironments(repos, workspace.membership);
    const ids = [...visible.values()]
      .filter((e) => e.permissions.has('secret:list'))
      .map((e) => e.environmentId);
    const counts = await repos.lifecycle.counts(
      workspace.scope,
      ids,
      now,
      new Date(now.getTime() + UPCOMING_DAYS * DAY_MS),
    );
    return {
      ...counts,
      openAlerts: workspace.membership.permissions.includes('audit:read')
        ? await this.alerts.openCount(workspace)
        : 0,
      horizonDays: UPCOMING_DAYS,
      generatedAt: now.toISOString(),
    };
  }

  async entry(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    secretId: string,
  ): Promise<LifecycleEntry> {
    const repos = this.repos;
    const { items } = await repos.lifecycle.entries(
      workspaceScopeOf(environment.scope),
      { environmentIds: [environment.scope.environmentId], managedOnly: false, secretId },
      { skip: 0, take: 1 },
      new Date(),
    );
    const standing = standingOf(caller, environment);
    const [entry] = await this.present(repos, environment.scope.workspaceId, items, () => standing);
    if (!entry) throw notFound();
    return entry;
  }

  private async requireManage(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    action: string,
    secretId: string | null,
  ): Promise<void> {
    if (environment.archived) {
      throw fail(HttpStatus.CONFLICT, 'ENVIRONMENT_ARCHIVED', 'This environment is archived.');
    }
    if (caller.project.permissions.has('rotation_policy:manage')) return;
    await this.repos.audit.append({
      ...environment.scope,
      actorUserId: caller.principal.userId,
      action: 'lifecycle.access_denied',
      outcome: 'DENIED',
      resourceType: 'secret',
      resourceId: secretId,
      requestId: caller.requestId,
      metadata: { attempted: action, permission: 'rotation_policy:manage' },
    });
    throw forbidden('You need rotation_policy:manage on this project');
  }

  /**
   * Creates or replaces the policy of one credential. Turning automatic
   * rotation on also takes `secret:rotate` here, because from then on
   * rotations run in this person's name.
   */
  async putPolicy(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    secretId: string,
    input: PolicyInput,
  ): Promise<LifecycleEntry> {
    await this.requireManage(caller, environment, 'lifecycle.policy_updated', secretId);
    const scope = environment.scope;
    const repos = this.repos;
    const secret = await repos.secrets.get(scope, secretId);
    if (!secret || secret.deletedAt) throw notFound();
    const provider = this.providers.check(input.mode, input.provider, input.providerConfig);
    if (input.autoRotate && !provider.info.capabilities.create) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        LIFECYCLE_ERROR_CODES.ROTATION_PROVIDER_INVALID,
        'This provider cannot create credentials, so it cannot rotate by itself.',
      );
    }
    if (input.autoRotate && !environment.permissions.has('secret:rotate')) {
      throw forbidden(
        environment.isProtected
          ? 'This environment is protected. secret:rotate must be granted to you on it directly before you turn on automatic rotation.'
          : 'You need secret:rotate on this environment to turn on automatic rotation',
      );
    }
    const people = [
      ...new Set([...(input.ownerUserId ? [input.ownerUserId] : []), ...input.notifyUserIds]),
    ];
    const members = await repos.lifecycle.membersAmong(scope.workspaceId, people);
    if (people.some((id) => !members.has(id))) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'VALIDATION_ERROR',
        'Owners and notification recipients must be active members of this workspace.',
      );
    }
    await this.requireTargets(repos, caller, environment, input.syncMappingIds);

    const now = new Date();
    const existing = await repos.lifecycle.policy(scope, secretId);
    const defaults = await repos.lifecycle.defaults(scope);
    const interval = input.rotationIntervalDays ?? defaults?.rotationIntervalDays ?? null;
    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
    const sameExpiry = existing?.expiresAt?.getTime() === expiresAt?.getTime();
    await repos.lifecycle.upsertPolicy(
      scope,
      secretId,
      {
        category: input.category,
        ownerUserId: input.ownerUserId,
        ownerTeam: input.ownerTeam === '' ? null : input.ownerTeam,
        expiresAt,
        // A date typed here is the person's statement; one a provider reported keeps its source.
        expirySource: expiresAt
          ? sameExpiry
            ? (existing?.expirySource ?? 'MANUAL')
            : 'MANUAL'
          : null,
        intervalDays: input.rotationIntervalDays,
        warningDays: input.warningDays ?? [],
        graceHours: input.graceHours,
        requireApproval: input.requireApproval,
        autoRotate: input.autoRotate,
        mode: input.mode,
        provider: input.mode === 'MANAGED' ? input.provider : null,
        providerConfig: input.providerConfig,
        notifyUserIds: input.notifyUserIds,
        escalateAfterHours: input.escalateAfterHours,
        syncMappingIds: input.syncMappingIds,
        nextRotationAt: nextRotationAfter(existing?.lastRotatedAt ?? now, interval),
      },
      caller.principal.userId,
    );
    await repos.audit.append({
      ...scope,
      actorUserId: caller.principal.userId,
      action: existing ? 'lifecycle.policy_updated' : 'lifecycle.policy_created',
      outcome: 'SUCCESS',
      resourceType: 'secret',
      resourceId: secretId,
      requestId: caller.requestId,
      metadata: {
        key: secret.key,
        category: input.category,
        mode: input.mode,
        provider: input.mode === 'MANAGED' ? input.provider : null,
        autoRotate: input.autoRotate,
        requireApproval: input.requireApproval,
        rotationIntervalDays: input.rotationIntervalDays,
        hasExpiry: expiresAt !== null,
        syncTargets: input.syncMappingIds.length,
      },
    });
    return this.entry(caller, environment, secretId);
  }

  /** Every target must be a mapping of this environment; anything else is refused, not skipped. */
  async requireTargets(
    repos: Repositories,
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    mappingIds: string[],
  ) {
    const mappings = await repos.lifecycle.mappings(caller.project.scope, mappingIds);
    const valid = mappings.filter((m) => m.environmentId === environment.scope.environmentId);
    if (valid.length !== mappingIds.length) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        LIFECYCLE_ERROR_CODES.ROTATION_TARGET_INVALID,
        'Choose synchronisation targets that are mapped from this environment.',
      );
    }
    return valid;
  }

  async deletePolicy(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    secretId: string,
  ): Promise<void> {
    await this.requireManage(caller, environment, 'lifecycle.policy_deleted', secretId);
    const repos = this.repos;
    if (await repos.rotations.activeForSecret(secretId)) {
      throw fail(
        HttpStatus.CONFLICT,
        LIFECYCLE_ERROR_CODES.ROTATION_IN_PROGRESS,
        'A rotation of this credential is under way. Wait for it or cancel it first.',
      );
    }
    if (!(await repos.lifecycle.deletePolicy(environment.scope, secretId))) throw notFound();
    await repos.audit.append({
      ...environment.scope,
      actorUserId: caller.principal.userId,
      action: 'lifecycle.policy_deleted',
      outcome: 'SUCCESS',
      resourceType: 'secret',
      resourceId: secretId,
      requestId: caller.requestId,
      metadata: {},
    });
  }

  async setPaused(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    secretId: string,
    paused: boolean,
  ): Promise<LifecycleEntry> {
    const action = paused ? 'lifecycle.schedule_paused' : 'lifecycle.schedule_resumed';
    await this.requireManage(caller, environment, action, secretId);
    const repos = this.repos;
    const done = await repos.lifecycle.setPaused(
      environment.scope,
      secretId,
      paused ? new Date() : null,
      caller.principal.userId,
    );
    if (!done) {
      throw fail(
        HttpStatus.NOT_FOUND,
        LIFECYCLE_ERROR_CODES.LIFECYCLE_POLICY_REQUIRED,
        'This credential has no lifecycle policy.',
      );
    }
    await repos.audit.append({
      ...environment.scope,
      actorUserId: caller.principal.userId,
      action,
      outcome: 'SUCCESS',
      resourceType: 'secret',
      resourceId: secretId,
      requestId: caller.requestId,
      metadata: {},
    });
    return this.entry(caller, environment, secretId);
  }

  async defaults(environment: AuthorizedEnvironment): Promise<LifecycleDefaults> {
    return presentDefaults(await this.repos.lifecycle.defaults(environment.scope));
  }

  async putDefaults(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    input: z.output<typeof lifecycleDefaultsInputSchema>,
  ): Promise<LifecycleDefaults> {
    await this.requireManage(caller, environment, 'lifecycle.defaults_updated', null);
    const repos = this.repos;
    const record: LifecycleDefaultsRecord = await repos.lifecycle.upsertDefaults(
      environment.scope,
      {
        warningDays: input.warningDays ?? [],
        rotationIntervalDays: input.rotationIntervalDays,
        requireApproval: input.requireApproval,
      },
      caller.principal.userId,
    );
    await repos.lifecycle.rescheduleInherited(
      environment.scope,
      input.rotationIntervalDays,
      new Date(),
    );
    await repos.audit.append({
      ...environment.scope,
      actorUserId: caller.principal.userId,
      action: 'lifecycle.defaults_updated',
      outcome: 'SUCCESS',
      resourceType: 'environment',
      resourceId: environment.scope.environmentId,
      requestId: caller.requestId,
      metadata: {
        warningDays: (input.warningDays ?? []).join(','),
        rotationIntervalDays: input.rotationIntervalDays,
        requireApproval: input.requireApproval,
      },
    });
    return presentDefaults(record);
  }

  /**
   * Asks the credential's provider whether the stored value still works. The
   * value goes to the adapter of the provider named in the policy and nowhere
   * else: there is no address to configure. A manual credential has nothing to
   * ask, so the answer is UNVERIFIABLE and nothing is decrypted. VALID is
   * recorded only when the provider's check returned it.
   */
  async verify(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    secretId: string,
  ): Promise<VerificationResult> {
    const ctx = { principal: caller.principal, environment, requestId: caller.requestId };
    await this.authorization.require(
      ctx,
      'secret:rotate',
      'lifecycle.credential_verified',
      secretId,
    );
    const scope = environment.scope;
    const repos = this.repos;
    const policy = await repos.lifecycle.policy(scope, secretId);
    if (!policy) {
      throw fail(
        HttpStatus.NOT_FOUND,
        LIFECYCLE_ERROR_CODES.LIFECYCLE_POLICY_REQUIRED,
        'This credential has no lifecycle policy.',
      );
    }
    await this.limiter.consume({ userId: caller.principal.userId, action: 'rotation' });
    const provider = this.providers.resolve(policy.mode, policy.provider);
    const now = new Date();
    let status: VerificationResult['status'] = 'UNVERIFIABLE';
    let providerExpiresAt: Date | null = null;
    if (provider.info.capabilities.validate) {
      await this.authorization.requireStepUpIfProtected(
        ctx,
        secretId,
        'lifecycle.credential_verified',
      );
      const stored = await repos.secrets.currentVersion(scope, secretId);
      if (!stored) throw notFound();
      const value = await this.vault.open(ctx, secretId, stored, {
        attempted: 'lifecycle.credential_verified',
      });
      const providerCtx: ProviderContext = {
        workspaceId: scope.workspaceId,
        secretId,
        rotationId: `verify:${secretId}`,
        config: (policy.providerConfig ?? {}) as ProviderContext['config'],
      };
      try {
        const outcome = await provider.validate(providerCtx, {
          value,
          externalId: policy.externalCredentialId,
        });
        status = outcome.status;
        providerExpiresAt = outcome.expiresAt ?? null;
      } catch {
        // The provider's error is not recorded: it may quote what was sent.
        status = 'ERROR';
      }
    }
    await repos.lifecycle.recordVerification(scope.workspaceId, secretId, {
      status,
      at: now,
      providerExpiresAt,
    });
    await repos.audit.append({
      ...scope,
      actorUserId: caller.principal.userId,
      action: 'lifecycle.credential_verified',
      outcome: status === 'ERROR' ? 'FAILURE' : 'SUCCESS',
      resourceType: 'secret',
      resourceId: secretId,
      requestId: caller.requestId,
      metadata: { status, provider: provider.info.key },
    });
    const after = await repos.lifecycle.policy(scope, secretId);
    return {
      status,
      checkedAt: now.toISOString(),
      expiresAt: after?.expiresAt?.toISOString() ?? null,
    };
  }

  /** The scope of a policy's environment, for background work that starts from a policy row. */
  static scopeOf(workspaceId: string, projectId: string, environmentId: string) {
    return createAuthorizedEnvironmentScope(workspaceId, projectId, environmentId);
  }
}

export { standingOf, LIFECYCLE_DEFAULTS };
