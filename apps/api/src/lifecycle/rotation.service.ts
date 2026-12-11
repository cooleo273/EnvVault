import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import {
  createRepositories,
  getConstraintViolation,
  type LifecyclePolicyRecord,
  type Repositories,
  type RotationRecord,
  type ScheduledPolicy,
  type StagedReplacement,
  withTransaction,
} from '@envvault/database';
import {
  COLLABORATION_ERROR_CODES,
  LIFECYCLE_DEFAULTS,
  LIFECYCLE_ERROR_CODES,
  NOTIFICATION_TYPES,
  type ProviderConfig,
  requiredChangeApprovals,
  type requestRotationInputSchema,
  type retryRotationInputSchema,
  type Rotation,
  type RotationDetail,
  type RotationList,
  type RotationPreview,
  type rotationQuerySchema,
  type RotationTrigger,
  secretValueProblem,
} from '@envvault/shared';
import type { z } from 'zod';
import { currentEnvironmentPermissions } from '../auth/current-access.js';
import type { AuthorizedEnvironment } from '../auth/principal.js';
import { canReviewKind } from '../collaboration/access.js';
import { proposalDigest } from '../collaboration/proposal.js';
import { uuidV7 } from '../common/uuid-v7.js';
import { DatabaseService } from '../database/database.service.js';
import { backgroundCaller, backgroundEnvironment } from '../integrations/actor-access.js';
import type { ProjectCaller } from '../intelligence/environment-access.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SensitiveRateLimiter } from '../rate-limit/sensitive-rate-limiter.js';
import {
  SecretAuthorizationService,
  type SecretRequestContext,
} from '../secrets/secret-authorization.service.js';
import { invalidField, SecretVault } from '../secrets/secret-vault.service.js';
import { LifecycleService, standingOf } from './lifecycle.service.js';
import {
  canRotate,
  effectivePolicy,
  externalOf,
  fail,
  forbidden,
  notFound,
  presentAttempt,
  presentRotation,
} from './present.js';
import { RotationProviders } from './providers/registry.js';
import { RotationSync } from './rotation-sync.service.js';
import { SecurityAlertsService } from './security-alerts.service.js';

type RequestInput = z.output<typeof requestRotationInputSchema>;
type RetryInput = z.output<typeof retryRotationInputSchema>;
const DAY_MS = 86_400_000;
const ACTIVE_INDEX = 'credential_rotations_active_key';
const ATTEMPTED = 'rotation.requested';

interface Enqueue {
  caller: ProjectCaller;
  environment: AuthorizedEnvironment;
  policy: LifecyclePolicyRecord;
  secret: { id: string; key: string };
  trigger: RotationTrigger;
  reason: string | null;
  staged: StagedReplacement | null;
  replacementExpiresAt: Date | null;
  syncMappingIds: string[];
  reviewerIds: string[];
  acceptDowntime: boolean;
  approval: boolean;
  retryOfId: string | null;
  idempotencyKey: string | null;
  /** The scheduler treats a busy credential or a used slot as nothing to do. */
  quiet: boolean;
}

function inProgress() {
  return fail(
    HttpStatus.CONFLICT,
    LIFECYCLE_ERROR_CODES.ROTATION_IN_PROGRESS,
    'A rotation of this credential is already under way.',
  );
}

/**
 * Requesting, reading, cancelling and retrying rotations. Carrying one out is
 * the engine's job.
 *
 * Who may start one: `secret:rotate` on the environment, which a protected
 * environment never inherits. Where the person supplies the replacement
 * themselves that is a write of a value of their choosing, so `secret:write`
 * is needed as well. Neither permission returns a value: no response here
 * carries one, and a managed replacement is never shown to anyone.
 */
@Injectable()
export class RotationService {
  private readonly logger = new Logger(RotationService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly vault: SecretVault,
    private readonly authorization: SecretAuthorizationService,
    private readonly limiter: SensitiveRateLimiter,
    private readonly providers: RotationProviders,
    private readonly lifecycle: LifecycleService,
    private readonly sync: RotationSync,
    private readonly notifications: NotificationsService,
    private readonly alerts: SecurityAlertsService,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  private ctx(caller: ProjectCaller, environment: AuthorizedEnvironment): SecretRequestContext {
    return { principal: caller.principal, environment, requestId: caller.requestId };
  }

  private async policyOf(
    environment: AuthorizedEnvironment,
    secretId: string,
  ): Promise<{ policy: LifecyclePolicyRecord; secret: { id: string; key: string; type: string } }> {
    const repos = this.repos;
    const secret = await repos.secrets.get(environment.scope, secretId);
    if (!secret || secret.deletedAt) throw notFound();
    const policy = await repos.lifecycle.policy(environment.scope, secretId);
    if (!policy) {
      throw fail(
        HttpStatus.CONFLICT,
        LIFECYCLE_ERROR_CODES.LIFECYCLE_POLICY_REQUIRED,
        'Give this credential a lifecycle policy before rotating it.',
      );
    }
    return { policy, secret };
  }

  /** What a rotation requested now would do and need. Reads no value. */
  async preview(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    secretId: string,
  ): Promise<RotationPreview> {
    const { policy } = await this.policyOf(environment, secretId);
    const repos = this.repos;
    const provider = this.providers.resolve(policy.mode, policy.provider);
    const defaults = await repos.lifecycle.defaults(environment.scope);
    const secret = await repos.secrets.get(environment.scope, secretId);
    return {
      mode: policy.mode,
      provider: policy.mode === 'MANAGED' ? policy.provider : null,
      requiresApproval: effectivePolicy(policy, defaults, environment).requireApproval,
      requiresStepUp: environment.isProtected,
      overlapSupported: provider.supportsOverlap((policy.providerConfig ?? {}) as ProviderConfig),
      currentVersion: secret?.currentVersionNumber ?? null,
      targets: await this.sync.describe(caller, environment, policy.syncMappingIds),
    };
  }

  /** `secret:rotate`, plus `secret:write` for a value the person supplies. Refusals are audited. */
  private async requireRotate(
    ctx: SecretRequestContext,
    mode: 'MANUAL' | 'MANAGED',
    secretId: string,
    attempted: string,
  ): Promise<void> {
    await this.authorization.require(ctx, 'secret:rotate', attempted, secretId);
    if (mode === 'MANAGED' || ctx.environment.permissions.has('secret:write')) return;
    await this.vault.audit(
      this.repos,
      ctx,
      'secret.access_denied',
      secretId,
      { attempted, permission: 'secret:write' },
      { outcome: 'DENIED' },
    );
    throw forbidden(
      ctx.environment.isProtected
        ? 'This environment is protected. secret:write must be granted to you on it directly to supply a replacement value.'
        : 'Supplying a replacement value also needs secret:write on this environment',
    );
  }

  async request(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    secretId: string,
    input: RequestInput,
    options: { retryOfId?: string; trigger?: RotationTrigger } = {},
  ): Promise<Rotation> {
    const ctx = this.ctx(caller, environment);
    const { policy, secret } = await this.policyOf(environment, secretId);
    await this.requireRotate(ctx, policy.mode, secretId, ATTEMPTED);
    if (environment.archived) {
      throw fail(HttpStatus.CONFLICT, 'ENVIRONMENT_ARCHIVED', 'This environment is archived.');
    }
    const config = (policy.providerConfig ?? {}) as ProviderConfig;
    const provider = this.providers.check(policy.mode, policy.provider, config);
    if (policy.mode === 'MANUAL' && input.value === undefined) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        LIFECYCLE_ERROR_CODES.ROTATION_VALUE_REQUIRED,
        'Supply the replacement value: this credential is rotated by hand.',
      );
    }
    if (
      policy.mode === 'MANAGED' &&
      (input.value !== undefined || (input.expiresAt !== undefined && input.expiresAt !== null))
    ) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        LIFECYCLE_ERROR_CODES.ROTATION_VALUE_NOT_ALLOWED,
        'The provider creates the replacement for this credential. Do not supply a value or an expiry.',
      );
    }
    if (input.value !== undefined) {
      const problem = secretValueProblem(secret.type as never, input.value);
      if (problem !== null) throw invalidField('value', problem);
    }
    if (!provider.supportsOverlap(config) && !input.acceptDowntime) {
      throw fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        LIFECYCLE_ERROR_CODES.ROTATION_PLAN_REQUIRED,
        'This provider ends the old credential when it creates the new one. Confirm the expected outage to continue.',
      );
    }
    await this.authorization.requireStepUpIfProtected(ctx, secretId, ATTEMPTED);
    await this.limiter.consume({ userId: caller.principal.userId, action: 'rotation' });

    const repos = this.repos;
    const mappingIds = input.syncMappingIds ?? policy.syncMappingIds;
    await this.lifecycle.requireTargets(repos, caller, environment, mappingIds);
    const targets = await this.sync.describe(caller, environment, mappingIds);
    if (targets.some((t) => !t.authorized)) {
      await this.vault.audit(
        repos,
        ctx,
        'secret.access_denied',
        secretId,
        { attempted: ATTEMPTED, permission: 'secret:read,secret:export', reason: 'sync_target' },
        { outcome: 'DENIED' },
      );
      throw fail(
        HttpStatus.FORBIDDEN,
        LIFECYCLE_ERROR_CODES.ROTATION_NOT_AUTHORIZED,
        'Copying values to a deployment target needs secret:read and secret:export on this environment. Remove the targets or ask for access.',
      );
    }
    const defaults = await repos.lifecycle.defaults(environment.scope);
    const approval = effectivePolicy(policy, defaults, environment).requireApproval;
    if (approval) await this.requireReviewers(caller, environment, input.reviewerIds);
    if (await repos.rotations.activeForSecret(secretId)) throw inProgress();

    const staged =
      input.value === undefined
        ? null
        : await this.vault.seal(ctx, secretId, input.value, ATTEMPTED, { origin: 'UPDATE' });
    const record = await this.enqueue({
      caller,
      environment,
      policy,
      secret,
      trigger: options.trigger ?? 'MANUAL',
      reason: input.reason === undefined || input.reason === '' ? null : input.reason,
      staged,
      replacementExpiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      syncMappingIds: mappingIds,
      reviewerIds: input.reviewerIds,
      acceptDowntime: input.acceptDowntime,
      approval,
      retryOfId: options.retryOfId ?? null,
      idempotencyKey: null,
      quiet: false,
    });
    if (!record) throw inProgress();
    return presentRotation(record, standingOf(caller, environment));
  }

  private async requireReviewers(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    reviewerIds: readonly string[],
  ): Promise<void> {
    const repos = this.repos;
    for (const reviewerId of reviewerIds) {
      const permissions =
        reviewerId === caller.principal.userId
          ? new Set<string>()
          : await currentEnvironmentPermissions(repos, reviewerId, environment.scope);
      if (
        !canReviewKind('SECRET_ROTATION', { permissions, isProtected: environment.isProtected })
      ) {
        throw fail(
          HttpStatus.UNPROCESSABLE_ENTITY,
          COLLABORATION_ERROR_CODES.REVIEWER_NOT_ELIGIBLE,
          'Choose reviewers who can review changes in this environment. You cannot review your own request.',
        );
      }
    }
  }

  /**
   * Writes the rotation, and with it the change request it waits for when
   * approval is needed. One transaction, so neither exists without the other.
   */
  private async enqueue(input: Enqueue): Promise<RotationRecord | null> {
    const { caller, environment, policy, secret } = input;
    const scope = environment.scope;
    const id = uuidV7();
    const now = new Date();
    const current = await this.repos.secrets.get(scope, secret.id);
    const changeRequestId = input.approval ? uuidV7() : null;
    const title = `Rotate ${secret.key}`;
    const payload = {
      rotationId: id,
      secretId: secret.id,
      secretKey: secret.key,
      mode: policy.mode,
      provider: policy.mode === 'MANAGED' ? policy.provider : null,
      trigger: input.trigger,
      syncMappingIds: input.syncMappingIds,
      acceptDowntime: input.acceptDowntime,
      stagedVersionId: input.staged?.id ?? null,
    };
    try {
      const created = await withTransaction(this.database.client, async (tx) => {
        const repos = createRepositories(tx);
        const row = {
          id,
          ...scope,
          secretId: secret.id,
          status: input.approval ? ('AWAITING_APPROVAL' as const) : ('QUEUED' as const),
          trigger: input.trigger,
          mode: policy.mode,
          provider: policy.mode === 'MANAGED' ? policy.provider : null,
          reason: input.reason,
          requestedById: caller.principal.userId,
          retryOfId: input.retryOfId,
          maxAttempts: LIFECYCLE_DEFAULTS.maxAttempts,
          idempotencyKey: input.idempotencyKey,
          syncMappingIds: input.syncMappingIds,
          acceptDowntime: input.acceptDowntime,
          staged: input.staged,
          replacementExpiresAt: input.replacementExpiresAt,
          previousVersionId: current?.currentVersionId ?? null,
          previousVersionNumber: current?.currentVersionNumber ?? null,
          externalState: { previousExternalId: policy.externalCredentialId },
        };
        if (input.quiet) {
          if (!(await repos.rotations.createIfAbsent(row))) return false;
        } else {
          await repos.rotations.create(row);
        }
        if (changeRequestId) {
          await repos.changeRequests.create(
            scope,
            {
              id: changeRequestId,
              kind: 'SECRET_ROTATION',
              status: 'PENDING_REVIEW',
              title,
              description: input.reason,
              proposalDigest: proposalDigest({
                kind: 'SECRET_ROTATION',
                environmentId: scope.environmentId,
                items: [],
                payload,
              }),
              summary: { counts: { SECRET_ROTATION: 1 }, keys: [secret.key], truncated: false },
              payload,
              requiredApprovals: requiredChangeApprovals(environment.requiredApprovals),
              requestedById: caller.principal.userId,
              submittedAt: now,
              expiresAt: new Date(
                now.getTime() + LIFECYCLE_DEFAULTS.rotationRequestTtlDays * DAY_MS,
              ),
            },
            [],
            input.reviewerIds,
          );
          await repos.rotations.attachChangeRequest(id, changeRequestId);
        }
        await repos.audit.append({
          ...scope,
          actorUserId: caller.principal.userId,
          action: 'rotation.requested',
          outcome: 'SUCCESS',
          resourceType: 'secret',
          resourceId: secret.id,
          requestId: caller.requestId,
          metadata: {
            rotationId: id,
            key: secret.key,
            trigger: input.trigger,
            mode: policy.mode,
            provider: payload.provider,
            awaitingApproval: input.approval,
            changeRequestId,
            syncTargets: input.syncMappingIds.length,
            retryOf: input.retryOfId,
          },
        });
        return true;
      });
      if (!created) return null;
    } catch (error) {
      const violation = getConstraintViolation(error)?.constraint;
      if (
        violation === ACTIVE_INDEX ||
        violation === 'credential_rotations_workspace_id_idempotency_key_key'
      ) {
        if (input.quiet) return null;
        throw inProgress();
      }
      throw error;
    }
    if (changeRequestId) {
      const event = {
        scope,
        type: NOTIFICATION_TYPES.rotationApprovalRequired,
        title: 'A credential rotation needs approval',
        body: title,
        path: `change-requests/${changeRequestId}`,
      };
      await (input.reviewerIds.length > 0
        ? this.notifications.notify({
            ...event,
            dedupe: `rotation:${id}:approval`,
            users: input.reviewerIds,
          })
        : this.notifications.notify({
            ...event,
            dedupe: `rotation:${id}:approval`,
            audience: { permission: 'change_request:review', environmentId: scope.environmentId },
            exclude: [caller.principal.userId],
          }));
    }
    return this.repos.rotations.byId(id);
  }

  /**
   * A rotation started by the schedule or by an approaching expiry. It runs
   * as the person who last edited the policy, with that person's access as it
   * is now, and never without approval on a protected environment: a timer is
   * not a reviewer.
   */
  async requestScheduled(
    due: ScheduledPolicy,
    trigger: 'SCHEDULED' | 'EXPIRING',
    slot: string,
  ): Promise<boolean> {
    const { policy } = due;
    const repos = this.repos;
    const refuse = async (errorCode: string) => {
      await this.alerts.raise({
        workspaceId: policy.workspaceId,
        type: 'rotation.failed',
        kind: 'EVENT',
        severity: 'HIGH',
        title: `Automatic rotation of ${due.secretKey} could not start`,
        detail: { secretKey: due.secretKey, errorCode },
        dedupeKey: `rotation.refused:${policy.secretId}:${slot}`,
        projectId: due.projectId,
        environmentId: due.environmentId,
        secretId: policy.secretId,
        notify: [policy.ownerUserId, ...policy.notifyUserIds],
      });
      await repos.audit.appendSystem({
        workspaceId: policy.workspaceId,
        projectId: due.projectId,
        environmentId: due.environmentId,
        action: 'rotation.schedule_refused',
        outcome: 'DENIED',
        resourceType: 'secret',
        resourceId: policy.secretId,
        metadata: { trigger, errorCode },
      });
      return false;
    };
    const actorId = policy.updatedById ?? policy.createdById;
    if (!actorId) return refuse(LIFECYCLE_ERROR_CODES.ROTATION_NOT_AUTHORIZED);
    const caller = await backgroundCaller(repos, policy.workspaceId, due.projectId, actorId, null);
    const environment = caller
      ? await backgroundEnvironment(repos, caller, due.environmentId)
      : null;
    if (
      !caller ||
      !environment ||
      environment.archived ||
      !canRotate(standingOf(caller, environment), 'MANAGED')
    ) {
      return refuse(LIFECYCLE_ERROR_CODES.ROTATION_NOT_AUTHORIZED);
    }
    const config = (policy.providerConfig ?? {}) as ProviderConfig;
    let overlap: boolean;
    try {
      overlap = this.providers.check('MANAGED', policy.provider, config).supportsOverlap(config);
    } catch {
      return refuse(LIFECYCLE_ERROR_CODES.ROTATION_PROVIDER_INVALID);
    }
    // Nobody is there to accept an outage, so a provider without overlap never rotates by timer.
    if (!overlap) return refuse(LIFECYCLE_ERROR_CODES.ROTATION_PLAN_REQUIRED);
    const defaults = await repos.lifecycle.defaults(environment.scope);
    const approval =
      environment.isProtected || effectivePolicy(policy, defaults, environment).requireApproval;
    try {
      const record = await this.enqueue({
        caller,
        environment,
        policy,
        secret: { id: policy.secretId, key: due.secretKey },
        trigger,
        reason: trigger === 'SCHEDULED' ? 'Rotation interval elapsed' : 'Expiry approaching',
        staged: null,
        replacementExpiresAt: null,
        syncMappingIds: policy.syncMappingIds,
        reviewerIds: [],
        acceptDowntime: false,
        approval,
        retryOfId: null,
        idempotencyKey: `${trigger.toLowerCase()}:${policy.secretId}:${slot}`.slice(0, 128),
        quiet: true,
      });
      return record !== null;
    } catch (error) {
      this.logger.warn(
        `Scheduled rotation not queued (${error instanceof Error ? error.name : 'unknown'})`,
      );
      return false;
    }
  }

  private async load(environment: AuthorizedEnvironment, id: string): Promise<RotationRecord> {
    const record = await this.repos.rotations.get(environment.scope, id);
    if (!record) throw notFound();
    return record;
  }

  async get(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    id: string,
  ): Promise<RotationDetail> {
    const record = await this.load(environment, id);
    const attempts = await this.repos.rotations.attempts(id);
    return {
      ...presentRotation(record, standingOf(caller, environment)),
      attempts: attempts.map(presentAttempt),
    };
  }

  async list(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    secretId: string | undefined,
    query: z.output<typeof rotationQuerySchema>,
  ): Promise<RotationList> {
    const { items, total } = await this.repos.rotations.list(
      environment.scope,
      { secretId, status: query.status },
      { skip: (query.page - 1) * query.pageSize, take: query.pageSize },
    );
    const standing = standingOf(caller, environment);
    return {
      items: items.map((item) => presentRotation(item, standing)),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  /**
   * Stops a rotation that has not stored its replacement yet. One a worker
   * holds is asked to stop and does so at its next check; if the worker gets
   * past the point of no return first, the rotation finishes and says so.
   */
  async cancel(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    id: string,
  ): Promise<RotationDetail> {
    const record = await this.load(environment, id);
    const ctx = this.ctx(caller, environment);
    await this.requireRotate(ctx, record.mode, record.secretId, 'rotation.cancelled');
    await this.limiter.consume({ userId: caller.principal.userId, action: 'rotation' });
    const now = new Date();
    const result = await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      const outcome = await repos.rotations.cancel(id, {
        now,
        errorCode: null,
        errorMessage: 'Cancelled before the replacement was stored',
      });
      if (outcome === 'finished') return outcome;
      if (outcome === 'cancelled' && record.changeRequestId) {
        await repos.changeRequests.transition(
          record.changeRequestId,
          ['PENDING_REVIEW', 'APPROVED'],
          'CANCELLED',
          { now },
        );
      }
      await repos.audit.append({
        ...environment.scope,
        actorUserId: caller.principal.userId,
        action: outcome === 'cancelled' ? 'rotation.cancelled' : 'rotation.cancel_requested',
        outcome: 'SUCCESS',
        resourceType: 'secret',
        resourceId: record.secretId,
        requestId: caller.requestId,
        metadata: { rotationId: id, step: record.step },
      });
      return outcome;
    });
    if (result === 'finished') {
      throw fail(
        HttpStatus.CONFLICT,
        LIFECYCLE_ERROR_CODES.ROTATION_NOT_CANCELLABLE,
        'This rotation already stored its replacement or has finished, so it cannot be cancelled.',
      );
    }
    return this.get(caller, environment, id);
  }

  /**
   * PARTIAL: the same rotation continues with what is left after the stored
   * value (synchronisation, revocation). FAILED: a new rotation, from the
   * start. NEEDS_ATTENTION: the same, but only after someone confirms they
   * checked the provider, because EnvVault does not know what it did there.
   */
  async retry(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    id: string,
    input: RetryInput,
  ): Promise<Rotation> {
    const record = await this.load(environment, id);
    const ctx = this.ctx(caller, environment);
    await this.requireRotate(ctx, record.mode, record.secretId, 'rotation.retried');
    const now = new Date();
    if (record.status === 'PARTIAL') {
      await this.authorization.requireStepUpIfProtected(ctx, record.secretId, 'rotation.retried');
      await this.limiter.consume({ userId: caller.principal.userId, action: 'rotation' });
      try {
        if (!(await this.repos.rotations.resumePartial(id, now))) throw notFound();
      } catch (error) {
        if (getConstraintViolation(error)?.constraint === ACTIVE_INDEX) throw inProgress();
        throw error;
      }
      await this.repos.audit.append({
        ...environment.scope,
        actorUserId: caller.principal.userId,
        action: 'rotation.retried',
        outcome: 'SUCCESS',
        resourceType: 'secret',
        resourceId: record.secretId,
        requestId: caller.requestId,
        metadata: { rotationId: id, resumedAt: record.step },
      });
      return presentRotation(await this.load(environment, id), standingOf(caller, environment));
    }
    if (record.status !== 'FAILED' && record.status !== 'NEEDS_ATTENTION') {
      throw fail(
        HttpStatus.CONFLICT,
        LIFECYCLE_ERROR_CODES.ROTATION_NOT_RETRYABLE,
        'Only a failed or partial rotation, or one that needs attention, can be retried.',
      );
    }
    if (record.status === 'NEEDS_ATTENTION') {
      if (!input.acknowledgeExternalState) {
        throw fail(
          HttpStatus.UNPROCESSABLE_ENTITY,
          LIFECYCLE_ERROR_CODES.ROTATION_ACKNOWLEDGEMENT_REQUIRED,
          'Check what the provider holds for this credential, then confirm that you did before retrying.',
        );
      }
      const closed = await this.repos.rotations.closeUncertain(
        id,
        now,
        `Closed after a manual check at step ${externalOf(record).uncertainStep ?? record.step}`,
      );
      if (!closed) throw notFound();
      await this.repos.audit.append({
        ...environment.scope,
        actorUserId: caller.principal.userId,
        action: 'rotation.external_state_acknowledged',
        outcome: 'SUCCESS',
        resourceType: 'secret',
        resourceId: record.secretId,
        requestId: caller.requestId,
        metadata: { rotationId: id, step: record.step },
      });
    }
    return this.request(
      caller,
      environment,
      record.secretId,
      {
        reason: record.reason ?? undefined,
        value: input.value,
        syncMappingIds: record.syncMappingIds,
        reviewerIds: [],
        acceptDowntime: record.acceptDowntime,
      },
      { retryOfId: id, trigger: 'RETRY' },
    );
  }
}
