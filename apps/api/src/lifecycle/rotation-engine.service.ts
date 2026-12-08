import { Injectable, Logger } from '@nestjs/common';
import {
  createAuthorizedEnvironmentScope,
  createRepositories,
  type EnvironmentScope,
  type LifecyclePolicyRecord,
  type Repositories,
  type RotationOutcome,
  type RotationRecord,
  withTransaction,
} from '@envvault/database';
import {
  type AlertType,
  LIFECYCLE_DEFAULTS,
  LIFECYCLE_ERROR_CODES,
  nextRotationAfter,
  NOTIFICATION_TYPES,
  type NotificationType,
  type ProviderConfig,
  rotationBackoffMs,
  type RotationStep,
  rotationStepIndex,
  type RotationTargetResult,
} from '@envvault/shared';
import type { AuthorizedEnvironment } from '../auth/principal.js';
import { ApiException } from '../common/api-exception.js';
import { DatabaseService } from '../database/database.service.js';
import { backgroundCaller, backgroundEnvironment } from '../integrations/actor-access.js';
import type { ProjectCaller } from '../intelligence/environment-access.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import type { SecretRequestContext } from '../secrets/secret-authorization.service.js';
import { SecretVault } from '../secrets/secret-vault.service.js';
import { standingOf } from './lifecycle.service.js';
import {
  canRotate,
  effectivePolicy,
  type ExternalState,
  externalOf,
  targetsOf,
} from './present.js';
import {
  type ProviderContext,
  type RotationProvider,
  RotationProviderError,
} from './providers/provider.js';
import { RotationProviders } from './providers/registry.js';
import { RotationSync } from './rotation-sync.service.js';
import { SecurityAlertsService } from './security-alerts.service.js';

const LEASE_SECONDS = 60;
const HEARTBEAT_MS = 10_000;
const SYNC_POLL_MS = 30_000;
const CODES = LIFECYCLE_ERROR_CODES;

class LeaseLost extends Error {}

type Ending =
  | { kind: 'succeeded' }
  | { kind: 'cancelled' }
  | { kind: 'waiting'; for: 'SYNC' | 'GRACE_PERIOD'; until: Date }
  | { kind: 'retry'; code: string; message: string }
  | { kind: 'failed'; code: string; message: string }
  | { kind: 'partial'; code: string; message: string }
  | { kind: 'uncertain'; step: RotationStep; message: string };

interface Run {
  record: RotationRecord;
  workerId: string;
  scope: EnvironmentScope;
  state: ExternalState;
  targets: RotationTargetResult[];
  lastBeat: number;
  caller: ProjectCaller;
  environment: AuthorizedEnvironment;
  ctx: SecretRequestContext;
  policy: LifecyclePolicyRecord;
  provider: RotationProvider;
  config: ProviderConfig;
  providerCtx: ProviderContext;
}

const stored = (run: Pick<Run, 'record'>) => run.record.newVersionId !== null;

/**
 * Carries out claimed rotations.
 *
 * A provider and PostgreSQL can never commit together, so a rotation is a
 * sequence of steps, each recorded before the next begins:
 *
 *   AUTHORIZE  the requester's access and the approval, read again now
 *   CREATE     the provider issues the replacement; it is sealed and staged
 *   VALIDATE   the replacement is checked with the provider
 *   STORE      the staged envelope becomes the secret's new version
 *   SYNC       mapped deployment targets are synchronised through 5B and 5C
 *   ACTIVATE   the provider makes the replacement the primary credential
 *   REVOKE     the previous credential is ended, after any grace period
 *   COMPLETE
 *
 * Before a provider call the step is marked in flight; after it, the result
 * is checkpointed and the mark cleared. A run that dies in between leaves the
 * mark, and recovery reads it: a step that is safe to repeat is repeated, one
 * that is not stops the rotation for a person to look (NEEDS_ATTENTION).
 *
 * The previous credential is revoked only at the very end: after the
 * replacement validated, was stored, reached every target and was activated.
 * Any failure before that leaves the previous credential alone, and the
 * rotation reports what the provider confirmed in `externalState`.
 */
@Injectable()
export class RotationEngine {
  private readonly logger = new Logger(RotationEngine.name);
  private stopping = false;

  constructor(
    private readonly database: DatabaseService,
    private readonly vault: SecretVault,
    private readonly providers: RotationProviders,
    private readonly sync: RotationSync,
    private readonly notifications: NotificationsService,
    private readonly alerts: SecurityAlertsService,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  shutdown(): void {
    this.stopping = true;
  }

  claim(workerId: string, rotationId?: string, now: Date = new Date()): Promise<string | null> {
    return this.repos.rotations.claim({
      workerId,
      now,
      leaseSeconds: LEASE_SECONDS,
      ...(rotationId ? { rotationId } : {}),
    });
  }

  /** Runs one claimed rotation to the end of its attempt. Never throws for a rotation's own failure. */
  async run(
    rotationId: string,
    workerId: string,
    now: () => Date = () => new Date(),
  ): Promise<void> {
    const record = await this.repos.rotations.byId(rotationId);
    if (record?.leaseOwner !== workerId) return;
    let ending: Ending;
    let run: Run | null = null;
    try {
      const prepared = await this.authorize(record, workerId);
      if ('kind' in prepared) {
        ending = prepared;
      } else {
        run = prepared;
        if (record.attempt === 1 && record.step === 'AUTHORIZE') await this.started(run);
        ending = await this.execute(run, now);
      }
    } catch (error) {
      if (error instanceof LeaseLost) {
        this.logger.warn(`Rotation ${rotationId} moved to another worker; stopping`);
        return;
      }
      ending = this.unexpected(error, record);
    }
    await this.conclude(run?.record ?? record, workerId, ending, run, now());
  }

  /** Told once, to the owner and the listed recipients; the requester already knows. */
  private async started(run: Run): Promise<void> {
    const { record, policy } = run;
    await this.notifications.notify({
      scope: record,
      type: NOTIFICATION_TYPES.rotationStarted,
      title: 'A credential rotation started',
      body: record.secret.key,
      path: `environments/${record.environmentId}/lifecycle/${record.secretId}`,
      dedupe: `rotation:${record.id}:started`,
      users: [policy.ownerUserId, ...policy.notifyUserIds].filter(
        (id) => id !== record.requestedById,
      ),
    });
  }

  private unexpected(error: unknown, record: RotationRecord): Ending {
    if (error instanceof ApiException) {
      return this.stop(record, error.code, error.message);
    }
    // Nothing from the error reaches the rotation: it could carry a value or a provider response.
    this.logger.error(
      `Rotation failed unexpectedly (${error instanceof Error ? error.name : 'unknown'})`,
    );
    return {
      kind: 'retry',
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error interrupted the rotation',
    };
  }

  /** After the value is stored a rotation can no longer fail as a whole: what is left is partial. */
  private stop(
    record: Pick<RotationRecord, 'newVersionId'>,
    code: string,
    message: string,
  ): Ending {
    return { kind: record.newVersionId ? 'partial' : 'failed', code, message };
  }

  /**
   * Everything that allows this rotation, read from the database now: the
   * requester's membership and grants, the approval, the policy and the
   * provider. Runs at the start of every attempt, so access revoked while a
   * rotation waited stops it at its next step.
   */
  private async authorize(record: RotationRecord, workerId: string): Promise<Run | Ending> {
    const repos = this.repos;
    const denied = (message: string) => this.stop(record, CODES.ROTATION_NOT_AUTHORIZED, message);
    if (!record.requestedById)
      return denied('The person who requested this rotation no longer exists');
    const caller = await backgroundCaller(
      repos,
      record.workspaceId,
      record.projectId,
      record.requestedById,
      `rotation:${record.id}`,
    );
    const found = caller ? await backgroundEnvironment(repos, caller, record.environmentId) : null;
    if (!caller || !found || found.archived) {
      return denied('The requester no longer has access to this environment');
    }
    if (record.secret.deletedAt) {
      return this.stop(record, 'NOT_FOUND', 'The variable was deleted');
    }
    const scope = createAuthorizedEnvironmentScope(
      record.workspaceId,
      record.projectId,
      record.environmentId,
    );
    const policy = await repos.lifecycle.policy(scope, record.secretId);
    if (!policy) {
      return this.stop(record, CODES.LIFECYCLE_POLICY_REQUIRED, 'The lifecycle policy was removed');
    }
    if (!canRotate(standingOf(caller, found), record.mode)) {
      return denied('The requester may no longer rotate credentials in this environment');
    }
    const defaults = await repos.lifecycle.defaults(scope);
    const automatic = record.trigger === 'SCHEDULED' || record.trigger === 'EXPIRING';
    const needsApproval =
      effectivePolicy(policy, defaults, found).requireApproval || (automatic && found.isProtected);
    if (needsApproval || record.changeRequestId) {
      const request = record.changeRequestId
        ? await repos.rotations.changeRequestOf(record.changeRequestId)
        : null;
      const approved =
        request?.kind === 'SECRET_ROTATION' &&
        request.status === 'APPLIED' &&
        request.workspaceId === record.workspaceId &&
        (request.payload as { rotationId?: unknown } | null)?.rotationId === record.id;
      if (!approved) {
        return this.stop(
          record,
          CODES.ROTATION_APPROVAL_MISSING,
          'This rotation needs an approval it does not have',
        );
      }
    }
    const config = (policy.providerConfig ?? {}) as ProviderConfig;
    let provider: RotationProvider;
    try {
      provider = this.providers.check(record.mode, record.provider, config);
    } catch {
      return this.stop(
        record,
        CODES.ROTATION_PROVIDER_INVALID,
        'The rotation provider is not usable',
      );
    }
    const environment = record.changeRequestId
      ? { ...found, changeRequestId: record.changeRequestId }
      : found;
    return {
      record,
      workerId,
      scope,
      state: externalOf(record),
      targets: targetsOf(record),
      lastBeat: 0,
      caller,
      environment,
      ctx: { principal: caller.principal, environment, requestId: `rotation:${record.id}` },
      policy,
      provider,
      config,
      providerCtx: {
        workspaceId: record.workspaceId,
        secretId: record.secretId,
        rotationId: record.id,
        config,
      },
    };
  }

  private async beat(run: Run, force = false): Promise<{ cancelRequested: boolean }> {
    if (this.stopping) throw new LeaseLost();
    if (!force && Date.now() - run.lastBeat < HEARTBEAT_MS) return { cancelRequested: false };
    const held = await this.repos.rotations.heartbeat(
      run.record.id,
      run.workerId,
      new Date(),
      LEASE_SECONDS,
    );
    if (!held) throw new LeaseLost();
    run.lastBeat = Date.now();
    return held;
  }

  private async checkpoint(
    run: Run,
    patch: Parameters<Repositories['rotations']['checkpoint']>[2] = {},
  ): Promise<void> {
    const saved = await this.repos.rotations.checkpoint(run.record.id, run.workerId, {
      externalState: { ...run.state },
      targets: run.targets,
      ...patch,
    });
    if (!saved) throw new LeaseLost();
    if (patch.step) run.record = { ...run.record, step: patch.step };
  }

  private inFlight(run: Run, step: RotationStep | null): Promise<void> {
    return this.repos.rotations.setInFlight(run.record.id, run.record.attempt, step);
  }

  private async execute(run: Run, now: () => Date): Promise<Ending> {
    const steps: Record<RotationStep, (run: Run, at: Date) => Promise<Ending | null>> = {
      AUTHORIZE: () => Promise.resolve(null),
      CREATE: (r) => this.create(r),
      VALIDATE: (r) => this.validate(r),
      STORE: (r, at) => this.store(r, at),
      SYNC: (r, at) => this.synchronise(r, at),
      ACTIVATE: (r) => this.activate(r),
      REVOKE: (r, at) => this.revoke(r, at),
      COMPLETE: () => Promise.resolve({ kind: 'succeeded' }),
    };
    const order = Object.keys(steps) as RotationStep[];
    for (;;) {
      const step = run.record.step;
      const { cancelRequested } = await this.beat(run, true);
      if (
        cancelRequested &&
        rotationStepIndex(step) <= rotationStepIndex('STORE') &&
        !stored(run)
      ) {
        await this.discardReplacement(run);
        return { kind: 'cancelled' };
      }
      const ending = await steps[step](run, now());
      if (ending) return ending;
      const next = order[rotationStepIndex(run.record.step) + 1];
      if (!next) return { kind: 'succeeded' };
      // STORE advances inside its own transaction.
      if (run.record.step === step) await this.checkpoint(run, { step: next });
    }
  }

  /**
   * Whether an interrupted or unanswered create left nothing behind. True
   * when the provider says it issued nothing for this rotation, or when what
   * it issued could be found and revoked. False means nobody knows.
   */
  private async createLeftNothing(run: Pick<Run, 'provider' | 'providerCtx' | 'config'>) {
    const { provider, providerCtx, config } = run;
    if (provider.deduplicatesCreate(config)) return true;
    if (!provider.info.capabilities.identify || !provider.info.capabilities.revoke) return false;
    // Revoking the orphan is only safe while the previous credential still works.
    if (!provider.supportsOverlap(config)) return false;
    try {
      const orphan = await provider.identify(providerCtx);
      if (orphan) await provider.revoke(providerCtx, orphan);
      return true;
    } catch {
      return false;
    }
  }

  private async create(run: Run): Promise<Ending | null> {
    const repos = this.repos;
    if (await repos.rotations.staged(run.record.id)) return null;
    if (!run.provider.info.capabilities.create) {
      return {
        kind: 'failed',
        code: CODES.ROTATION_VALUE_REQUIRED,
        message: 'No replacement value was supplied for this rotation',
      };
    }
    await this.inFlight(run, 'CREATE');
    let created;
    try {
      created = await run.provider.create(run.providerCtx);
    } catch (error) {
      const failure = error instanceof RotationProviderError ? error.failure : 'TRANSIENT';
      if (failure === 'UNCERTAIN' && !(await this.createLeftNothing(run))) {
        return {
          kind: 'uncertain',
          step: 'CREATE',
          message:
            'The provider did not answer a request to create the replacement. It may have issued one.',
        };
      }
      await this.inFlight(run, null);
      return failure === 'PERMANENT'
        ? {
            kind: 'failed',
            code: CODES.ROTATION_PROVIDER_FAILED,
            message: 'The provider refused to create a replacement',
          }
        : {
            kind: 'retry',
            code: CODES.ROTATION_PROVIDER_FAILED,
            message: 'The provider could not create a replacement',
          };
    }
    run.state = { ...run.state, created: true, newExternalId: created.externalId };
    const version = await this.vault.seal(
      run.ctx,
      run.record.secretId,
      created.value,
      'rotation.executed',
      { origin: 'UPDATE' },
    );
    await this.checkpoint(run, { staged: version, replacementExpiresAt: created.expiresAt });
    await this.inFlight(run, null);
    return null;
  }

  /**
   * Ends a replacement that will not be used, where that is safe. Where the
   * provider already ended the previous credential the replacement is the
   * only one left, so it is kept and the rotation reports that instead.
   */
  private async discardReplacement(run: Run): Promise<void> {
    const id = run.state.newExternalId;
    if (!id || !run.state.created || run.state.replacementRevoked) return;
    if (!run.provider.info.capabilities.revoke || !run.provider.supportsOverlap(run.config)) return;
    try {
      await run.provider.revoke(run.providerCtx, id);
      run.state = { ...run.state, replacementRevoked: true };
    } catch {
      // Reported through externalState: created and not revoked.
    }
  }

  private async validate(run: Run): Promise<Ending | null> {
    const repos = this.repos;
    const staged = await repos.rotations.staged(run.record.id);
    if (!staged) {
      return {
        kind: 'failed',
        code: 'SECRET_INTEGRITY_ERROR',
        message: 'The staged replacement is missing',
      };
    }
    const value = await this.vault.open(run.ctx, run.record.secretId, staged.stored, {
      attempted: 'rotation.executed',
    });
    let status: Awaited<ReturnType<RotationProvider['validate']>>;
    try {
      status = await run.provider.validate(run.providerCtx, {
        value,
        externalId: run.state.newExternalId ?? null,
      });
    } catch {
      status = { status: 'ERROR' };
    }
    await this.checkpoint(run, {
      validationStatus: status.status,
      ...(status.expiresAt ? { replacementExpiresAt: status.expiresAt } : {}),
    });
    run.record = { ...run.record, validationStatus: status.status };
    if (status.status === 'VALID') return null;
    // A credential nobody can check is stored on the person's word, and stays marked as unverified.
    if (status.status === 'UNVERIFIABLE' && !run.provider.info.capabilities.validate) return null;
    if (status.status === 'ERROR') {
      return {
        kind: 'retry',
        code: CODES.ROTATION_VALIDATION_FAILED,
        message: 'The replacement could not be checked with the provider',
      };
    }
    await this.discardReplacement(run);
    return {
      kind: 'failed',
      code: CODES.ROTATION_VALIDATION_FAILED,
      message: `The provider reported the replacement as ${status.status}. It was not stored.`,
    };
  }

  /**
   * The one database transaction of a rotation: the staged envelope becomes
   * the current version, leaves the rotation row, and the policy starts its
   * next period. The same repository call as any other write, so history
   * stays append only and the previous version stays recoverable.
   */
  private async store(run: Run, now: Date): Promise<Ending | null> {
    const { record } = run;
    const staged = await this.repos.rotations.staged(record.id);
    const secret = await this.repos.secrets.get(run.scope, record.secretId);
    if (!staged || !secret || secret.deletedAt) {
      return {
        kind: 'failed',
        code: 'NOT_FOUND',
        message: 'The variable or its replacement is gone',
      };
    }
    const defaults = await this.repos.lifecycle.defaults(run.scope);
    const interval = effectivePolicy(run.policy, defaults, run.environment).rotationIntervalDays;
    const fresh = await this.repos.rotations.byId(record.id);
    const written = await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      const result = await repos.secrets.update(
        run.scope,
        record.secretId,
        secret.revision,
        {},
        {
          ...staged.version,
          origin: 'UPDATE',
          changeReason: 'Credential rotation',
          restoredFromVersionId: null,
        },
        run.caller.principal.userId,
      );
      const versionNumber = result?.versionNumber ?? null;
      if (versionNumber === null) return null;
      const moved = await repos.rotations.stored(record.id, run.workerId, {
        newVersionId: staged.version.id,
        newVersionNumber: versionNumber,
        step: 'SYNC',
      });
      if (!moved) throw new LeaseLost();
      await repos.lifecycle.afterRotation(record.workspaceId, record.secretId, {
        at: now,
        nextRotationAt: nextRotationAfter(now, interval),
        expiresAt: fresh?.replacementExpiresAt ?? null,
        expirySource: record.mode === 'MANAGED' ? 'PROVIDER' : 'MANUAL',
        externalCredentialId: run.state.newExternalId ?? null,
        verificationStatus: record.validationStatus,
      });
      await this.vault.audit(repos, run.ctx, 'secret.rotated', record.secretId, {
        rotationId: record.id,
        key: record.secret.key,
        version: versionNumber,
        previousVersion: record.previousVersionNumber,
        mode: record.mode,
        provider: record.provider,
        trigger: record.trigger,
        validation: record.validationStatus,
      });
      return versionNumber;
    });
    if (written === null) {
      return {
        kind: 'retry',
        code: 'SECRET_CONFLICT',
        message: 'The variable changed while the rotation was storing its replacement',
      };
    }
    run.record = {
      ...record,
      step: 'SYNC',
      newVersionId: staged.version.id,
      newVersionNumber: written,
    };
    return null;
  }

  /**
   * Queues a synchronisation per target and waits for them. A target that
   * was refused, failed or is still waiting when the window closes makes the
   * rotation partial: the new value is stored, some targets still hold the
   * old one, and so the previous credential is not revoked.
   */
  private async synchronise(run: Run, now: Date): Promise<Ending | null> {
    const { record } = run;
    if (record.syncMappingIds.length === 0) return null;
    const repos = this.repos;
    const retrying = run.targets.some((t) => ['FAILED', 'REFUSED', 'TIMED_OUT'].includes(t.status));
    if (retrying) run.state = { ...run.state, syncDeadline: null };
    const described = await this.sync.describe(run.caller, run.environment, record.syncMappingIds);
    const results: RotationTargetResult[] = [];
    for (const mappingId of record.syncMappingIds) {
      const known = run.targets.find((t) => t.mappingId === mappingId);
      const target = described.find((t) => t.mappingId === mappingId);
      if (
        known?.status === 'SYNCED' ||
        known?.status === 'PENDING' ||
        known?.status === 'AWAITING_APPROVAL'
      ) {
        results.push(known);
        continue;
      }
      if (known?.status === 'TIMED_OUT' && known.jobId) {
        results.push({ ...known, status: 'PENDING' });
        continue;
      }
      if (!target) {
        results.push({
          mappingId,
          target: known?.target ?? 'Removed target',
          jobId: null,
          status: 'REFUSED',
          adoption: 'NOT_VERIFIABLE',
          errorCode: CODES.ROTATION_TARGET_INVALID,
        });
        continue;
      }
      const key = known ? `${record.id}:r${String(record.attempt)}` : record.id;
      const earlier = await repos.rotations.syncJobByKey(
        record.workspaceId,
        `manual:rotation:${key}:${mappingId}`,
      );
      results.push(
        earlier
          ? {
              mappingId,
              target: target.target,
              jobId: earlier.id,
              status: 'PENDING',
              adoption: 'NOT_VERIFIABLE',
              errorCode: null,
            }
          : await this.sync.start(run.caller, target, key),
      );
      run.targets = [
        ...results,
        ...run.targets.filter((t) => !results.some((r) => r.mappingId === t.mappingId)),
      ];
      await this.checkpoint(run);
    }
    run.targets = await Promise.all(results.map((r) => this.sync.refresh(r)));
    const deadline = run.state.syncDeadline
      ? new Date(run.state.syncDeadline)
      : new Date(now.getTime() + LIFECYCLE_DEFAULTS.syncWaitMinutes * 60_000);
    run.state = { ...run.state, syncDeadline: deadline.toISOString() };
    const open = run.targets.filter(
      (t) => t.status === 'PENDING' || t.status === 'AWAITING_APPROVAL',
    );
    if (open.length > 0 && now < deadline) {
      await this.checkpoint(run);
      return {
        kind: 'waiting',
        for: 'SYNC',
        until: new Date(Math.min(deadline.getTime(), now.getTime() + SYNC_POLL_MS)),
      };
    }
    run.targets = run.targets.map((t) =>
      t.status === 'PENDING' || t.status === 'AWAITING_APPROVAL'
        ? { ...t, status: 'TIMED_OUT' }
        : t,
    );
    await this.checkpoint(run);
    if (run.targets.every((t) => t.status === 'SYNCED')) return null;
    return {
      kind: 'partial',
      code: CODES.ROTATION_SYNC_INCOMPLETE,
      message:
        'The new value is stored, but not every deployment target has it. The previous credential was not revoked.',
    };
  }

  private async activate(run: Run): Promise<Ending | null> {
    const id = run.state.newExternalId;
    if (!run.provider.info.capabilities.activate || !id || run.state.activated) return null;
    await this.inFlight(run, 'ACTIVATE');
    try {
      await run.provider.activate(run.providerCtx, id);
    } catch (error) {
      const failure = error instanceof RotationProviderError ? error.failure : 'TRANSIENT';
      if (failure === 'UNCERTAIN') {
        return {
          kind: 'uncertain',
          step: 'ACTIVATE',
          message: 'The provider did not answer a request to activate the replacement.',
        };
      }
      await this.inFlight(run, null);
      return failure === 'PERMANENT'
        ? {
            kind: 'partial',
            code: CODES.ROTATION_PROVIDER_FAILED,
            message:
              'The new value is stored, but the provider refused to activate it. The previous credential was not revoked.',
          }
        : {
            kind: 'retry',
            code: CODES.ROTATION_PROVIDER_FAILED,
            message: 'The provider could not activate the replacement',
          };
    }
    run.state = { ...run.state, activated: true };
    await this.checkpoint(run);
    await this.inFlight(run, null);
    return null;
  }

  /**
   * The last step, and the only one that takes something away. It runs only
   * for a replacement the provider itself reported VALID, after every target
   * was synchronised and the replacement activated, and after the policy's
   * grace period.
   */
  private async revoke(run: Run, now: Date): Promise<Ending | null> {
    const previous = run.state.previousExternalId;
    if (!run.provider.info.capabilities.revoke || !previous || run.state.previousRevoked) {
      return null;
    }
    if (run.record.validationStatus !== 'VALID') {
      return {
        kind: 'partial',
        code: CODES.ROTATION_REVOCATION_FAILED,
        message: 'The replacement was never verified, so the previous credential was kept.',
      };
    }
    if (run.policy.graceHours > 0) {
      const after = run.state.revokeAfter
        ? new Date(run.state.revokeAfter)
        : new Date(now.getTime() + run.policy.graceHours * 3_600_000);
      if (!run.state.revokeAfter) {
        run.state = { ...run.state, revokeAfter: after.toISOString() };
        await this.checkpoint(run);
      }
      if (now < after) return { kind: 'waiting', for: 'GRACE_PERIOD', until: after };
    }
    await this.inFlight(run, 'REVOKE');
    try {
      await run.provider.revoke(run.providerCtx, previous);
    } catch (error) {
      await this.inFlight(run, null);
      const failure = error instanceof RotationProviderError ? error.failure : 'TRANSIENT';
      // Revoking twice is harmless, so even an unanswered request is simply tried again.
      return failure === 'PERMANENT'
        ? {
            kind: 'partial',
            code: CODES.ROTATION_REVOCATION_FAILED,
            message:
              'The new credential is in use, but the provider refused to revoke the previous one. It may still be valid.',
          }
        : {
            kind: 'retry',
            code: CODES.ROTATION_REVOCATION_FAILED,
            message: 'The provider could not revoke the previous credential',
          };
    }
    run.state = { ...run.state, previousRevoked: true };
    await this.checkpoint(run);
    await this.inFlight(run, null);
    return null;
  }

  /** Turns an ending into the row's next state, bounded retries included. */
  private async outcomeOf(
    record: RotationRecord,
    ending: Ending,
    run: Run | null,
    now: Date,
  ): Promise<RotationOutcome> {
    const base = {
      now,
      errorCode: null,
      errorMessage: null,
      ...(run ? { externalState: { ...run.state }, targets: run.targets } : {}),
    };
    switch (ending.kind) {
      case 'succeeded':
        return { ...base, status: 'SUCCEEDED', attemptStatus: 'SUCCEEDED' };
      case 'cancelled':
        return {
          ...base,
          status: 'CANCELLED',
          attemptStatus: 'SUCCEEDED',
          errorMessage: 'Cancelled before the replacement was stored',
        };
      case 'waiting':
        return {
          ...base,
          status: 'WAITING',
          attemptStatus: 'RUNNING',
          waitingFor: ending.for,
          scheduledAt: ending.until,
        };
      case 'uncertain':
        return {
          ...base,
          status: 'NEEDS_ATTENTION',
          attemptStatus: 'FAILED',
          errorCode: CODES.ROTATION_OUTCOME_UNCERTAIN,
          errorMessage: ending.message,
          keepInFlight: true,
          externalState: { ...(run?.state ?? externalOf(record)), uncertainStep: ending.step },
        };
      case 'partial':
        return {
          ...base,
          status: 'PARTIAL',
          attemptStatus: 'FAILED',
          errorCode: ending.code,
          errorMessage: ending.message,
        };
      case 'failed':
      case 'retry': {
        const failures = (await this.repos.rotations.failedAttempts(record.id)) + 1;
        const exhausted = ending.kind === 'failed' || failures >= record.maxAttempts;
        if (!exhausted) {
          return {
            ...base,
            status: 'RETRY_SCHEDULED',
            attemptStatus: 'FAILED',
            errorCode: ending.code,
            errorMessage: ending.message,
            scheduledAt: new Date(now.getTime() + rotationBackoffMs(failures)),
          };
        }
        const isStored = (run?.record ?? record).newVersionId !== null;
        const orphaned =
          run !== null &&
          !isStored &&
          run.state.created === true &&
          !run.state.replacementRevoked &&
          !run.provider.supportsOverlap(run.config);
        if (orphaned) {
          // The provider ended the previous credential and holds a replacement EnvVault did not store.
          return {
            ...base,
            status: 'NEEDS_ATTENTION',
            attemptStatus: 'FAILED',
            errorCode: ending.code,
            errorMessage: `${ending.message}. The provider already replaced the previous credential, so no stored value is valid.`,
          };
        }
        if (run && !isStored && ending.kind === 'retry') await this.discardReplacement(run);
        return {
          ...base,
          ...(run ? { externalState: { ...run.state } } : {}),
          status: isStored ? 'PARTIAL' : 'FAILED',
          attemptStatus: 'FAILED',
          errorCode: ending.code,
          errorMessage: ending.message,
        };
      }
    }
  }

  private async conclude(
    record: RotationRecord,
    workerId: string,
    ending: Ending,
    run: Run | null,
    now: Date,
  ): Promise<void> {
    const outcome = await this.outcomeOf(record, ending, run, now);
    const done = await withTransaction(this.database.client, async (tx) => {
      const repos = createRepositories(tx);
      const finished = await repos.rotations.finish(record.id, workerId, record.attempt, outcome);
      if (!finished) return false;
      if (outcome.status === 'WAITING' || outcome.status === 'RETRY_SCHEDULED') return true;
      await repos.audit.appendSystem({
        workspaceId: record.workspaceId,
        projectId: record.projectId,
        environmentId: record.environmentId,
        action: `rotation.${outcome.status.toLowerCase()}`,
        outcome:
          outcome.status === 'SUCCEEDED' || outcome.status === 'CANCELLED' ? 'SUCCESS' : 'FAILURE',
        resourceType: 'secret',
        resourceId: record.secretId,
        metadata: {
          rotationId: record.id,
          key: record.secret.key,
          step: record.step,
          attempt: record.attempt,
          errorCode: outcome.errorCode,
          requestedById: record.requestedById,
        },
      });
      return true;
    });
    if (done) await this.announce(record, outcome, run?.policy ?? null);
  }

  /** Tells the people concerned how a rotation ended. Names and codes only. */
  private async announce(
    record: RotationRecord,
    outcome: Pick<RotationOutcome, 'status' | 'errorCode'>,
    policy: Pick<LifecyclePolicyRecord, 'ownerUserId' | 'notifyUserIds'> | null,
  ): Promise<void> {
    const people = [record.requestedById, policy?.ownerUserId, ...(policy?.notifyUserIds ?? [])];
    const key = record.secret.key;
    const event = (type: NotificationType, title: string) =>
      this.notifications.notify({
        scope: record,
        type,
        title,
        body: outcome.errorCode ? `${key} (${outcome.errorCode})` : key,
        path: `environments/${record.environmentId}/lifecycle/${record.secretId}`,
        dedupe: `rotation:${record.id}:${type}:${String(record.attempt)}`,
        users: people,
      });
    const alert = (type: AlertType, severity: 'MEDIUM' | 'HIGH' | 'CRITICAL', title: string) =>
      this.alerts.raise({
        workspaceId: record.workspaceId,
        type,
        kind: 'EVENT',
        severity,
        title,
        detail: { secretKey: key, errorCode: outcome.errorCode },
        dedupeKey: `${type}:${record.id}`,
        projectId: record.projectId,
        environmentId: record.environmentId,
        secretId: record.secretId,
        rotationId: record.id,
        notify: people,
        countRepeat: true,
      });
    switch (outcome.status) {
      case 'SUCCEEDED':
        await event(NOTIFICATION_TYPES.rotationCompleted, 'A credential was rotated');
        break;
      case 'NEEDS_ATTENTION':
        await alert(
          'rotation.needs_attention',
          'CRITICAL',
          `Rotation of ${key} needs a manual check`,
        );
        await event(NOTIFICATION_TYPES.rotationFailed, 'A rotation needs a manual check');
        break;
      case 'FAILED':
        if (outcome.errorCode === CODES.ROTATION_VALIDATION_FAILED) {
          await alert(
            'rotation.validation_failed',
            'HIGH',
            `The replacement for ${key} failed validation`,
          );
          await event(
            NOTIFICATION_TYPES.rotationValidationFailed,
            'A replacement credential failed validation',
          );
        } else {
          await alert('rotation.failed', 'HIGH', `Rotation of ${key} failed`);
          await event(NOTIFICATION_TYPES.rotationFailed, 'A credential rotation failed');
        }
        break;
      case 'PARTIAL':
        if (outcome.errorCode === CODES.ROTATION_SYNC_INCOMPLETE) {
          await alert(
            'rotation.sync_incomplete',
            'MEDIUM',
            `Rotation of ${key}: synchronisation incomplete`,
          );
          await event(
            NOTIFICATION_TYPES.rotationSyncIncomplete,
            'A rotated credential did not reach every target',
          );
        } else if (outcome.errorCode === CODES.ROTATION_REVOCATION_FAILED) {
          await alert(
            'rotation.revocation_failed',
            'HIGH',
            `The previous credential for ${key} was not revoked`,
          );
          await event(
            NOTIFICATION_TYPES.rotationRevocationFailed,
            'A previous credential was not revoked',
          );
        } else {
          await alert('rotation.failed', 'HIGH', `Rotation of ${key} did not finish`);
          await event(NOTIFICATION_TYPES.rotationFailed, 'A credential rotation did not finish');
        }
        break;
      default:
        break;
    }
  }

  /**
   * Rotations whose worker stopped renewing its lease. What happens next
   * depends on the step that was in flight: nothing or a repeatable step is
   * retried, an unrepeatable one stops for a person.
   */
  async recoverExpired(now: Date, limit: number): Promise<number> {
    const repos = this.repos;
    let recovered = 0;
    for (const row of await repos.rotations.expired(now, limit)) {
      if (!row.leaseOwner) continue;
      const record = await repos.rotations.byId(row.id);
      if (!record) continue;
      const inFlight = await repos.rotations.inFlightStep(row.id, row.attempt);
      let doubt: RotationStep | null = inFlight === 'ACTIVATE' ? 'ACTIVATE' : null;
      if (inFlight === 'CREATE') {
        const policy = await repos.lifecycle.policy(
          createAuthorizedEnvironmentScope(
            record.workspaceId,
            record.projectId,
            record.environmentId,
          ),
          record.secretId,
        );
        const config = (policy?.providerConfig ?? {}) as ProviderConfig;
        let clean: boolean;
        try {
          const provider = this.providers.resolve(record.mode, record.provider);
          clean = await this.createLeftNothing({
            provider,
            config,
            providerCtx: {
              workspaceId: record.workspaceId,
              secretId: record.secretId,
              rotationId: record.id,
              config,
            },
          });
        } catch {
          clean = false;
        }
        if (!clean) doubt = 'CREATE';
      }
      const ending: Ending = doubt
        ? {
            kind: 'uncertain',
            step: doubt,
            message: `The worker stopped during ${doubt.toLowerCase()} at the provider. Check what the provider holds.`,
          }
        : {
            kind: 'retry',
            code: CODES.ROTATION_WORKER_LOST,
            message: 'The worker stopped responding',
          };
      const outcome = await this.outcomeOf(record, ending, null, now);
      const moved = await withTransaction(this.database.client, async (tx) => {
        const txRepos = createRepositories(tx);
        const finished = await txRepos.rotations.finish(row.id, row.leaseOwner ?? '', row.attempt, {
          ...outcome,
          attemptStatus: 'ABANDONED',
          keepInFlight: true,
        });
        if (!finished) return false;
        await txRepos.audit.appendSystem({
          workspaceId: record.workspaceId,
          projectId: record.projectId,
          environmentId: record.environmentId,
          action: 'rotation.recovered',
          outcome: 'FAILURE',
          resourceType: 'secret',
          resourceId: record.secretId,
          metadata: {
            rotationId: record.id,
            attempt: row.attempt,
            status: outcome.status,
            step: record.step,
            inFlight,
          },
        });
        return true;
      });
      if (!moved) continue;
      recovered += 1;
      await this.announce(record, outcome, null);
    }
    return recovered;
  }

  /** Cancels rotations whose approval request was rejected, cancelled or expired. */
  async closeUnapproved(now: Date, limit: number): Promise<number> {
    const repos = this.repos;
    let closed = 0;
    for (const { id } of await repos.rotations.orphanedApprovals(limit)) {
      const record = await repos.rotations.byId(id);
      if (!record) continue;
      const result = await repos.rotations.cancel(id, {
        now,
        errorCode: CODES.ROTATION_APPROVAL_MISSING,
        errorMessage: 'The approval request was closed without an approval',
      });
      if (result !== 'cancelled') continue;
      closed += 1;
      await repos.audit.appendSystem({
        workspaceId: record.workspaceId,
        projectId: record.projectId,
        environmentId: record.environmentId,
        action: 'rotation.cancelled',
        outcome: 'SUCCESS',
        resourceType: 'secret',
        resourceId: record.secretId,
        metadata: { rotationId: id, reason: 'approval_closed' },
      });
    }
    return closed;
  }
}
