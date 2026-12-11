import { HttpStatus } from '@nestjs/common';
import type {
  LifecycleDefaultsRecord,
  LifecyclePolicyRecord,
  LifecycleRow,
  RotationAttemptRecord,
  RotationRecord,
  SecurityAlertRecord,
} from '@envvault/database';
import {
  directWritesRequireChangeRequest,
  isRotationCancellable,
  LIFECYCLE_DEFAULTS,
  type LifecycleDefaults,
  type LifecycleEntry,
  type LifecyclePolicy,
  type ProviderConfig,
  type Rotation,
  type RotationAttempt,
  type RotationTargetResult,
  type SecurityAlert,
} from '@envvault/shared';
import { ApiException } from '../common/api-exception.js';

export function fail(status: number, code: string, message: string): ApiException {
  return new ApiException(status, code, message);
}

export function notFound(): ApiException {
  return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Not found');
}

export function forbidden(message = 'You do not have permission to perform this action') {
  return new ApiException(HttpStatus.FORBIDDEN, 'FORBIDDEN', message);
}

/** What the lifecycle rules need to know about an environment and the caller's standing on it. */
export interface Standing {
  isProtected: boolean;
  requiredApprovals: number;
  permissions: ReadonlySet<string>;
  projectPermissions: ReadonlySet<string>;
}

interface User {
  id: string;
  email: string;
  displayName: string | null;
}

export interface EffectivePolicy {
  warningDays: number[];
  warningDaysSource: 'POLICY' | 'ENVIRONMENT' | 'DEFAULT';
  rotationIntervalDays: number | null;
  rotationIntervalSource: 'POLICY' | 'ENVIRONMENT' | 'NONE';
  requireApproval: boolean;
  approvalSources: ('POLICY' | 'ENVIRONMENT' | 'REVIEW')[];
}

/**
 * Inheritance, spelled out: a policy's own value wins, then the environment's
 * default, then the built in one. Approval is the exception: any source that
 * asks for it is enough, and none can switch it off for another.
 */
export function effectivePolicy(
  policy: Pick<LifecyclePolicyRecord, 'warningDays' | 'intervalDays' | 'requireApproval'>,
  defaults: Pick<
    LifecycleDefaultsRecord,
    'warningDays' | 'rotationIntervalDays' | 'requireApproval'
  > | null,
  environment: { isProtected: boolean; requiredApprovals: number },
): EffectivePolicy {
  const sorted = (days: number[]) => [...new Set(days)].sort((a, b) => b - a);
  const approvalSources: EffectivePolicy['approvalSources'] = [];
  if (policy.requireApproval) approvalSources.push('POLICY');
  if (defaults?.requireApproval) approvalSources.push('ENVIRONMENT');
  if (directWritesRequireChangeRequest(environment)) approvalSources.push('REVIEW');
  const [warningDays, warningDaysSource]: [number[], EffectivePolicy['warningDaysSource']] =
    policy.warningDays.length > 0
      ? [sorted(policy.warningDays), 'POLICY']
      : defaults && defaults.warningDays.length > 0
        ? [sorted(defaults.warningDays), 'ENVIRONMENT']
        : [[...LIFECYCLE_DEFAULTS.warningDays], 'DEFAULT'];
  return {
    warningDays,
    warningDaysSource,
    rotationIntervalDays: policy.intervalDays ?? defaults?.rotationIntervalDays ?? null,
    rotationIntervalSource:
      policy.intervalDays !== null
        ? 'POLICY'
        : defaults?.rotationIntervalDays
          ? 'ENVIRONMENT'
          : 'NONE',
    requireApproval: approvalSources.length > 0,
    approvalSources,
  };
}

const iso = (date: Date | null) => date?.toISOString() ?? null;

export function presentDefaults(record: LifecycleDefaultsRecord | null): LifecycleDefaults {
  return {
    warningDays: record && record.warningDays.length > 0 ? record.warningDays : null,
    rotationIntervalDays: record?.rotationIntervalDays ?? null,
    requireApproval: record?.requireApproval ?? false,
    updatedAt: iso(record?.updatedAt ?? null),
  };
}

export function presentPolicy(
  policy: LifecyclePolicyRecord,
  defaults: LifecycleDefaultsRecord | null,
  environment: { isProtected: boolean; requiredApprovals: number },
  users: Map<string, User>,
): LifecyclePolicy {
  return {
    id: policy.id,
    category: policy.category,
    owner: policy.owner,
    ownerTeam: policy.ownerTeam,
    expiresAt: iso(policy.expiresAt),
    expirySource: policy.expirySource,
    rotationIntervalDays: policy.intervalDays,
    effective: effectivePolicy(policy, defaults, environment),
    warningDays: policy.warningDays.length > 0 ? policy.warningDays : null,
    graceHours: policy.graceHours,
    requireApproval: policy.requireApproval,
    autoRotate: policy.autoRotate,
    paused: policy.pausedAt !== null,
    mode: policy.mode,
    provider: policy.provider,
    providerConfig: (policy.providerConfig ?? {}) as ProviderConfig,
    externalCredentialId: policy.externalCredentialId,
    notifyUsers: policy.notifyUserIds.flatMap((id) => {
      const user = users.get(id);
      return user ? [user] : [];
    }),
    escalateAfterHours: policy.escalateAfterHours,
    syncMappingIds: policy.syncMappingIds,
    lastRotatedAt: iso(policy.lastRotatedAt),
    nextRotationAt: iso(policy.nextRotationAt),
    verification: { status: policy.verificationStatus, checkedAt: iso(policy.verifiedAt) },
    revokedAt: iso(policy.revokedAt),
    createdAt: policy.createdAt.toISOString(),
    updatedAt: policy.updatedAt.toISOString(),
  };
}

/** Starting a rotation: `secret:rotate`, and `secret:write` too where the person supplies the value. */
export function canRotate(standing: Standing, mode: 'MANUAL' | 'MANAGED'): boolean {
  return (
    standing.permissions.has('secret:rotate') &&
    (mode === 'MANAGED' || standing.permissions.has('secret:write'))
  );
}

export function presentEntry(
  row: LifecycleRow,
  policy: LifecyclePolicyRecord | null,
  defaults: LifecycleDefaultsRecord | null,
  standing: Standing,
  users: Map<string, User>,
): LifecycleEntry {
  return {
    secret: {
      id: row.secretId,
      key: row.key,
      type: row.type as LifecycleEntry['secret']['type'],
      currentVersion: row.currentVersion,
      createdAt: row.secretCreatedAt.toISOString(),
    },
    environment: { id: row.environmentId, name: row.environmentName, isProtected: row.isProtected },
    project: { id: row.projectId, name: row.projectName },
    status: row.status as LifecycleEntry['status'],
    health: row.health as LifecycleEntry['health'],
    workflow: row.workflow as LifecycleEntry['workflow'],
    rotationDue: row.rotationDue,
    policy: policy ? presentPolicy(policy, defaults, standing, users) : null,
    activeRotationId: row.activeRotationId,
    can: {
      manage: standing.projectPermissions.has('rotation_policy:manage'),
      rotate: policy !== null && canRotate(standing, policy.mode),
    },
  };
}

export interface ExternalState {
  created?: boolean;
  activated?: boolean;
  previousRevoked?: boolean;
  replacementRevoked?: boolean;
  uncertainStep?: Rotation['step'] | null;
  newExternalId?: string | null;
  previousExternalId?: string | null;
  /** When the grace period before revocation ends. */
  revokeAfter?: string | null;
  /** When waiting for synchronisation stops. */
  syncDeadline?: string | null;
}

export function externalOf(record: Pick<RotationRecord, 'externalState'>): ExternalState {
  return (record.externalState ?? {}) as ExternalState;
}

export function targetsOf(record: Pick<RotationRecord, 'targets'>): RotationTargetResult[] {
  return Array.isArray(record.targets) ? (record.targets as RotationTargetResult[]) : [];
}

export function isRetryable(record: Pick<RotationRecord, 'status'>): boolean {
  return (
    record.status === 'PARTIAL' || record.status === 'FAILED' || record.status === 'NEEDS_ATTENTION'
  );
}

export function presentRotation(record: RotationRecord, standing: Standing): Rotation {
  const external = externalOf(record);
  const allowed = canRotate(standing, record.mode);
  return {
    id: record.id,
    secret: { id: record.secretId, key: record.secret.key },
    environment: {
      id: record.environmentId,
      name: record.environment.name,
      isProtected: record.environment.isProtected,
    },
    project: { id: record.projectId, name: record.environment.project.name },
    status: record.status,
    step: record.step,
    trigger: record.trigger,
    mode: record.mode,
    provider: record.provider,
    reason: record.reason,
    requestedBy: record.requestedBy,
    changeRequestId: record.changeRequestId,
    retryOfId: record.retryOfId,
    attempt: record.attempt,
    maxAttempts: record.maxAttempts,
    previousVersion: record.previousVersionNumber,
    newVersion: record.newVersionNumber,
    validation: record.validationStatus,
    external: {
      created: external.created === true,
      activated: external.activated === true,
      previousRevoked: external.previousRevoked === true,
      replacementRevoked: external.replacementRevoked === true,
      uncertainStep: external.uncertainStep ?? null,
    },
    targets: targetsOf(record),
    errorCode: record.errorCode,
    errorMessage: record.errorMessage,
    scheduledAt: record.scheduledAt.toISOString(),
    waitingFor: record.waitingFor as Rotation['waitingFor'],
    startedAt: iso(record.startedAt),
    finishedAt: iso(record.finishedAt),
    createdAt: record.createdAt.toISOString(),
    can: {
      cancel:
        allowed &&
        record.cancelRequestedAt === null &&
        isRotationCancellable(record.status, record.step),
      retry: allowed && isRetryable(record),
    },
  };
}

export function presentAttempt(attempt: RotationAttemptRecord): RotationAttempt {
  return {
    number: attempt.number,
    status: attempt.status,
    step: attempt.step,
    errorCode: attempt.errorCode,
    startedAt: attempt.startedAt.toISOString(),
    finishedAt: iso(attempt.finishedAt),
  };
}

const text = (value: unknown) => (typeof value === 'string' ? value : null);
const whole = (value: unknown) => (typeof value === 'number' ? Math.trunc(value) : null);

/** An alert opens the page its subject lives on; ids only, never anything typed by a person. */
export function alertLink(record: SecurityAlertRecord): string {
  const base = `/workspaces/${record.workspaceId}`;
  if (record.projectId && record.environmentId && record.secretId) {
    return `${base}/projects/${record.projectId}/environments/${record.environmentId}/lifecycle/${record.secretId}`;
  }
  return `${base}/security/monitoring?alert=${record.id}`;
}

export function presentAlert(record: SecurityAlertRecord, canManage: boolean): SecurityAlert {
  const detail = (record.detail ?? {}) as Record<string, unknown>;
  return {
    id: record.id,
    type: record.type as SecurityAlert['type'],
    kind: record.kind,
    severity: record.severity,
    status: record.status,
    title: record.title,
    detail: {
      count: whole(detail.count),
      threshold: whole(detail.threshold),
      windowMinutes: whole(detail.windowMinutes),
      secretKey: text(detail.secretKey),
      errorCode: text(detail.errorCode),
      daysLeft: whole(detail.daysLeft),
      serviceIdentityId: text(detail.serviceIdentityId),
    },
    project: record.project,
    environment: record.environment,
    secretId: record.secretId,
    rotationId: record.rotationId,
    subject: record.subject,
    assignee: record.assignee,
    acknowledgedBy: record.acknowledgedBy,
    acknowledgedAt: iso(record.acknowledgedAt),
    resolvedAt: iso(record.resolvedAt),
    escalatedAt: iso(record.escalatedAt),
    occurrences: record.occurrences,
    firstSeenAt: record.firstSeenAt.toISOString(),
    lastSeenAt: record.lastSeenAt.toISOString(),
    link: alertLink(record),
    can: { manage: canManage },
  };
}
