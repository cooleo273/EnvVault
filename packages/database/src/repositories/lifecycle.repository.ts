import type { DbClient } from '../client.js';
import {
  type CredentialCategory,
  type CredentialExpirySource,
  type CredentialRotationAttemptStatus,
  type CredentialRotationMode,
  type CredentialRotationStatus,
  type CredentialRotationStep,
  type CredentialRotationTrigger,
  type CredentialValidationStatus,
  Prisma,
  type SecurityAlertKind,
  type SecurityAlertSeverity,
  type SecurityAlertStatus,
} from '../generated/prisma/client.js';
import type { EnvironmentScope, ProjectScope, WorkspaceScope } from '../scope.js';
import type { NewSecretVersion, StoredSecretVersion } from './secret.repository.js';

const userRef = { select: { id: true, email: true, displayName: true } } as const;

const policySelect = {
  id: true,
  workspaceId: true,
  secretId: true,
  category: true,
  ownerUserId: true,
  owner: userRef,
  ownerTeam: true,
  expiresAt: true,
  expirySource: true,
  intervalDays: true,
  warningDays: true,
  warnedDays: true,
  graceHours: true,
  requireApproval: true,
  autoRotate: true,
  mode: true,
  provider: true,
  providerConfig: true,
  externalCredentialId: true,
  notifyUserIds: true,
  escalateAfterHours: true,
  syncMappingIds: true,
  pausedAt: true,
  isEnabled: true,
  lastRotatedAt: true,
  nextRotationAt: true,
  verificationStatus: true,
  verifiedAt: true,
  revokedAt: true,
  createdById: true,
  updatedById: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.SecretRotationPolicySelect;

export type LifecyclePolicyRecord = Prisma.SecretRotationPolicyGetPayload<{
  select: typeof policySelect;
}>;

export interface LifecyclePolicyData {
  category: CredentialCategory;
  ownerUserId: string | null;
  ownerTeam: string | null;
  expiresAt: Date | null;
  expirySource: CredentialExpirySource | null;
  intervalDays: number | null;
  warningDays: number[];
  graceHours: number;
  requireApproval: boolean;
  autoRotate: boolean;
  mode: CredentialRotationMode;
  provider: string | null;
  providerConfig: Record<string, string | number | boolean>;
  notifyUserIds: string[];
  escalateAfterHours: number | null;
  syncMappingIds: string[];
  nextRotationAt: Date | null;
}

export interface LifecycleDefaultsRecord {
  warningDays: number[];
  rotationIntervalDays: number | null;
  requireApproval: boolean;
  updatedAt: Date;
}

export interface LifecycleFilter {
  /** Environments the caller may list secrets in. Nothing outside them is returned. */
  environmentIds: string[];
  projectId?: string | undefined;
  environmentId?: string | undefined;
  ownerUserId?: string | undefined;
  provider?: string | undefined;
  status?: string | undefined;
  expiresBefore?: Date | undefined;
  expiresAfter?: Date | undefined;
  q?: string | undefined;
  managedOnly: boolean;
  secretId?: string | undefined;
}

export interface LifecycleRow {
  secretId: string;
  key: string;
  type: string;
  currentVersion: number | null;
  secretCreatedAt: Date;
  environmentId: string;
  environmentName: string;
  isProtected: boolean;
  projectId: string;
  projectName: string;
  health: string;
  workflow: string;
  status: string;
  rotationDue: boolean;
  activeRotationId: string | null;
}

export interface LifecycleCounts {
  managed: number;
  expiringSoon: number;
  expired: number;
  unknownExpiry: number;
  rotationDue: number;
  upcomingRotations: number;
  activeRotations: number;
  failedRotations: number;
  pendingApprovals: number;
}

/** A policy the scheduler looks at, with where its credential lives. */
export interface ScheduledPolicy {
  policy: LifecyclePolicyRecord;
  secretKey: string;
  projectId: string;
  environmentId: string;
  isProtected: boolean;
  environmentWarningDays: number[];
  environmentIntervalDays: number | null;
  environmentRequiresApproval: boolean;
}

const ACTIVE_ROTATION: CredentialRotationStatus[] = [
  'AWAITING_APPROVAL',
  'QUEUED',
  'RUNNING',
  'RETRY_SCHEDULED',
  'WAITING',
  'NEEDS_ATTENTION',
];
const CLOSED_ROTATION: CredentialRotationStatus[] = ['SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED'];
const DEFAULT_WIDEST_WARNING_DAYS = 30;

function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * Health and workflow of every live secret in the given environments, in SQL
 * so lists can filter and count on them. Mirrors lifecycleHealth,
 * lifecycleWorkflow and lifecycleStatus of @envvault/shared; an integration
 * test compares the two.
 */
function lifecycleCte(workspaceId: string, environmentIds: string[], now: Date): Prisma.Sql {
  return Prisma.sql`
    WITH base AS (
      SELECT s."id" AS secret_id, s."key", s."type"::text AS type, s."created_at" AS secret_created_at,
             cv."version_number" AS current_version,
             e."id" AS environment_id, e."name" AS environment_name, e."is_protected",
             pr."id" AS project_id, pr."name" AS project_name,
             p."id" AS policy_id, p."expires_at", p."next_rotation_at", p."paused_at", p."revoked_at",
             p."owner_user_id", p."provider",
             COALESCE(
               (SELECT max(d) FROM unnest(p."warning_days") d),
               (SELECT max(d) FROM unnest(ed."warning_days") d),
               ${DEFAULT_WIDEST_WARNING_DAYS}
             ) AS widest,
             a."status"::text AS active_status, a."id" AS active_id,
             f."status"::text AS last_status, f."error_code" AS last_error
      FROM "secrets" s
      JOIN "environments" e ON e."id" = s."environment_id"
      JOIN "projects" pr ON pr."id" = s."project_id"
      LEFT JOIN "secret_versions" cv ON cv."id" = s."current_version_id"
      LEFT JOIN "secret_rotation_policies" p ON p."secret_id" = s."id"
      LEFT JOIN "environment_lifecycle_defaults" ed ON ed."environment_id" = s."environment_id"
      LEFT JOIN LATERAL (
        SELECT r."id", r."status" FROM "credential_rotations" r
        WHERE r."secret_id" = s."id"
          AND r."status"::text IN ('AWAITING_APPROVAL', 'QUEUED', 'RUNNING', 'RETRY_SCHEDULED', 'WAITING', 'NEEDS_ATTENTION')
        LIMIT 1
      ) a ON true
      LEFT JOIN LATERAL (
        SELECT r."status", r."error_code" FROM "credential_rotations" r
        WHERE r."secret_id" = s."id" AND r."status"::text IN ('SUCCEEDED', 'PARTIAL', 'FAILED')
        ORDER BY r."created_at" DESC, r."id" DESC
        LIMIT 1
      ) f ON true
      WHERE s."workspace_id" = ${workspaceId}::uuid
        AND s."deleted_at" IS NULL
        AND s."environment_id" = ANY(${environmentIds}::uuid[])
    ), graded AS (
      SELECT base.*,
        CASE
          WHEN "expires_at" IS NULL THEN 'UNKNOWN'
          WHEN "expires_at" <= ${now} THEN 'EXPIRED'
          WHEN "expires_at" <= ${now}::timestamptz + make_interval(days => widest) THEN 'EXPIRING_SOON'
          ELSE 'ACTIVE'
        END AS health,
        CASE
          WHEN "revoked_at" IS NOT NULL THEN 'REVOKED'
          WHEN active_status = 'AWAITING_APPROVAL' THEN 'ROTATION_PENDING'
          WHEN active_status = 'NEEDS_ATTENTION' THEN 'ROTATION_FAILED'
          WHEN active_status IS NOT NULL THEN 'ROTATING'
          WHEN last_status = 'FAILED' AND last_error = 'ROTATION_VALIDATION_FAILED' THEN 'VALIDATION_FAILED'
          WHEN last_status = 'FAILED' THEN 'ROTATION_FAILED'
          ELSE 'IDLE'
        END AS workflow,
        ("next_rotation_at" IS NOT NULL AND "next_rotation_at" <= ${now} AND "paused_at" IS NULL) AS rotation_due
      FROM base
    ), lifecycle AS (
      SELECT graded.*, CASE WHEN workflow = 'IDLE' THEN health ELSE workflow END AS status FROM graded
    )`;
}

/** Lifecycle policies and the views built on them. */
export class LifecycleRepository {
  constructor(private readonly db: DbClient) {}

  async policy(scope: EnvironmentScope, secretId: string): Promise<LifecyclePolicyRecord | null> {
    return this.db.secretRotationPolicy.findFirst({
      where: {
        secretId,
        workspaceId: scope.workspaceId,
        secret: { environmentId: scope.environmentId, projectId: scope.projectId, deletedAt: null },
      },
      select: policySelect,
    });
  }

  async policiesFor(workspaceId: string, secretIds: string[]): Promise<LifecyclePolicyRecord[]> {
    if (secretIds.length === 0) return [];
    return this.db.secretRotationPolicy.findMany({
      where: { workspaceId, secretId: { in: secretIds } },
      select: policySelect,
    });
  }

  /**
   * Creates or replaces a policy. A changed expiry starts its warnings over,
   * because the thresholds already announced belonged to the old date.
   */
  async upsertPolicy(
    scope: EnvironmentScope,
    secretId: string,
    data: LifecyclePolicyData,
    userId: string,
  ): Promise<LifecyclePolicyRecord> {
    const existing = await this.db.secretRotationPolicy.findUnique({
      where: { workspaceId_secretId: { workspaceId: scope.workspaceId, secretId } },
      select: { expiresAt: true },
    });
    const expiryChanged = existing?.expiresAt?.getTime() !== data.expiresAt?.getTime();
    const fields = {
      ...data,
      providerConfig: data.providerConfig as Prisma.InputJsonObject,
      updatedById: userId,
    };
    return this.db.secretRotationPolicy.upsert({
      where: { workspaceId_secretId: { workspaceId: scope.workspaceId, secretId } },
      create: { ...fields, workspaceId: scope.workspaceId, secretId, createdById: userId },
      update: {
        ...fields,
        ...(expiryChanged ? { warnedDays: [], expiredNotifiedAt: null } : {}),
      },
      select: policySelect,
    });
  }

  async deletePolicy(scope: EnvironmentScope, secretId: string): Promise<boolean> {
    const result = await this.db.secretRotationPolicy.deleteMany({
      where: {
        secretId,
        workspaceId: scope.workspaceId,
        secret: { environmentId: scope.environmentId },
      },
    });
    return result.count === 1;
  }

  async setPaused(
    scope: EnvironmentScope,
    secretId: string,
    pausedAt: Date | null,
    userId: string,
  ): Promise<boolean> {
    const result = await this.db.secretRotationPolicy.updateMany({
      where: {
        secretId,
        workspaceId: scope.workspaceId,
        secret: { environmentId: scope.environmentId },
      },
      data: { pausedAt, updatedById: userId },
    });
    return result.count === 1;
  }

  async recordVerification(
    workspaceId: string,
    secretId: string,
    input: { status: CredentialValidationStatus; at: Date; providerExpiresAt?: Date | null },
  ): Promise<void> {
    await this.db.secretRotationPolicy.updateMany({
      where: { workspaceId, secretId },
      data: {
        verificationStatus: input.status,
        verifiedAt: input.at,
        // Only a date the provider reported replaces what is recorded.
        ...(input.providerExpiresAt
          ? { expiresAt: input.providerExpiresAt, expirySource: 'PROVIDER' as const }
          : {}),
      },
    });
  }

  /**
   * The policy after its credential was replaced. The old expiry described the
   * old credential, so it is overwritten even when the new one is unknown.
   */
  async afterRotation(
    workspaceId: string,
    secretId: string,
    input: {
      at: Date;
      nextRotationAt: Date | null;
      expiresAt: Date | null;
      expirySource: CredentialExpirySource | null;
      externalCredentialId: string | null;
      verificationStatus: CredentialValidationStatus | null;
    },
  ): Promise<void> {
    await this.db.secretRotationPolicy.updateMany({
      where: { workspaceId, secretId },
      data: {
        lastRotatedAt: input.at,
        nextRotationAt: input.nextRotationAt,
        expiresAt: input.expiresAt,
        expirySource: input.expiresAt ? input.expirySource : null,
        externalCredentialId: input.externalCredentialId,
        verificationStatus: input.verificationStatus,
        verifiedAt: input.verificationStatus ? input.at : null,
        warnedDays: [],
        expiredNotifiedAt: null,
        revokedAt: null,
      },
    });
  }

  async markWarned(policyId: string, days: number[]): Promise<void> {
    await this.db.secretRotationPolicy.update({
      where: { id: policyId },
      data: { warnedDays: { push: days } },
    });
  }

  async markExpiredNotified(policyId: string, now: Date): Promise<boolean> {
    const result = await this.db.secretRotationPolicy.updateMany({
      where: { id: policyId, expiredNotifiedAt: null },
      data: { expiredNotifiedAt: now },
    });
    return result.count === 1;
  }

  async defaults(scope: EnvironmentScope): Promise<LifecycleDefaultsRecord | null> {
    return this.db.environmentLifecycleDefaults.findUnique({
      where: { environmentId: scope.environmentId },
      select: {
        warningDays: true,
        rotationIntervalDays: true,
        requireApproval: true,
        updatedAt: true,
      },
    });
  }

  async defaultsFor(environmentIds: string[]): Promise<Map<string, LifecycleDefaultsRecord>> {
    if (environmentIds.length === 0) return new Map();
    const rows = await this.db.environmentLifecycleDefaults.findMany({
      where: { environmentId: { in: environmentIds } },
      select: {
        environmentId: true,
        warningDays: true,
        rotationIntervalDays: true,
        requireApproval: true,
        updatedAt: true,
      },
    });
    return new Map(rows.map(({ environmentId, ...rest }) => [environmentId, rest]));
  }

  async upsertDefaults(
    scope: EnvironmentScope,
    data: { warningDays: number[]; rotationIntervalDays: number | null; requireApproval: boolean },
    userId: string,
  ): Promise<LifecycleDefaultsRecord> {
    return this.db.environmentLifecycleDefaults.upsert({
      where: { environmentId: scope.environmentId },
      create: { ...scope, ...data, updatedById: userId },
      update: { ...data, updatedById: userId },
      select: {
        warningDays: true,
        rotationIntervalDays: true,
        requireApproval: true,
        updatedAt: true,
      },
    });
  }

  private conditions(filter: LifecycleFilter): Prisma.Sql {
    const parts: Prisma.Sql[] = [Prisma.sql`true`];
    if (filter.managedOnly) parts.push(Prisma.sql`policy_id IS NOT NULL`);
    if (filter.secretId) parts.push(Prisma.sql`secret_id = ${filter.secretId}::uuid`);
    if (filter.projectId) parts.push(Prisma.sql`project_id = ${filter.projectId}::uuid`);
    if (filter.environmentId) {
      parts.push(Prisma.sql`environment_id = ${filter.environmentId}::uuid`);
    }
    if (filter.ownerUserId) parts.push(Prisma.sql`"owner_user_id" = ${filter.ownerUserId}::uuid`);
    if (filter.provider) parts.push(Prisma.sql`"provider" = ${filter.provider}`);
    if (filter.status) parts.push(Prisma.sql`status = ${filter.status}`);
    if (filter.expiresBefore) parts.push(Prisma.sql`"expires_at" <= ${filter.expiresBefore}`);
    if (filter.expiresAfter) parts.push(Prisma.sql`"expires_at" >= ${filter.expiresAfter}`);
    if (filter.q) parts.push(Prisma.sql`"key" ILIKE ${likePattern(filter.q)}`);
    return Prisma.join(parts, ' AND ');
  }

  /** Soonest expiry first; credentials without a date come last. */
  async entries(
    scope: WorkspaceScope,
    filter: LifecycleFilter,
    page: { skip: number; take: number },
    now: Date,
  ): Promise<{ items: LifecycleRow[]; total: number }> {
    if (filter.environmentIds.length === 0) return { items: [], total: 0 };
    const where = this.conditions(filter);
    const rows = await this.db.$queryRaw<
      {
        secret_id: string;
        key: string;
        type: string;
        current_version: number | null;
        secret_created_at: Date;
        environment_id: string;
        environment_name: string;
        is_protected: boolean;
        project_id: string;
        project_name: string;
        health: string;
        workflow: string;
        status: string;
        rotation_due: boolean;
        active_id: string | null;
        total: bigint;
      }[]
    >`${lifecycleCte(scope.workspaceId, filter.environmentIds, now)}
      SELECT secret_id, "key", type, current_version, secret_created_at, environment_id,
             environment_name, "is_protected", project_id, project_name, health, workflow, status,
             rotation_due, active_id, count(*) OVER () AS total
      FROM lifecycle
      WHERE ${where}
      ORDER BY "expires_at" ASC NULLS LAST, "key" ASC, secret_id ASC
      OFFSET ${page.skip} LIMIT ${page.take}`;
    return {
      total: Number(rows[0]?.total ?? 0),
      items: rows.map((r) => ({
        secretId: r.secret_id,
        key: r.key,
        type: r.type,
        currentVersion: r.current_version,
        secretCreatedAt: r.secret_created_at,
        environmentId: r.environment_id,
        environmentName: r.environment_name,
        isProtected: r.is_protected,
        projectId: r.project_id,
        projectName: r.project_name,
        health: r.health,
        workflow: r.workflow,
        status: r.status,
        rotationDue: r.rotation_due,
        activeRotationId: r.active_id,
      })),
    };
  }

  async counts(
    scope: WorkspaceScope,
    environmentIds: string[],
    now: Date,
    horizon: Date,
  ): Promise<LifecycleCounts> {
    const zero: LifecycleCounts = {
      managed: 0,
      expiringSoon: 0,
      expired: 0,
      unknownExpiry: 0,
      rotationDue: 0,
      upcomingRotations: 0,
      activeRotations: 0,
      failedRotations: 0,
      pendingApprovals: 0,
    };
    if (environmentIds.length === 0) return zero;
    const rows = await this.db.$queryRaw<Record<keyof LifecycleCounts, bigint>[]>`
      ${lifecycleCte(scope.workspaceId, environmentIds, now)}
      SELECT
        count(*) FILTER (WHERE policy_id IS NOT NULL) AS "managed",
        count(*) FILTER (WHERE policy_id IS NOT NULL AND health = 'EXPIRING_SOON') AS "expiringSoon",
        count(*) FILTER (WHERE policy_id IS NOT NULL AND health = 'EXPIRED') AS "expired",
        count(*) FILTER (WHERE policy_id IS NOT NULL AND health = 'UNKNOWN') AS "unknownExpiry",
        count(*) FILTER (WHERE rotation_due) AS "rotationDue",
        count(*) FILTER (
          WHERE "next_rotation_at" > ${now} AND "next_rotation_at" <= ${horizon} AND "paused_at" IS NULL
        ) AS "upcomingRotations",
        count(*) FILTER (WHERE workflow = 'ROTATING') AS "activeRotations",
        count(*) FILTER (WHERE workflow IN ('ROTATION_FAILED', 'VALIDATION_FAILED')) AS "failedRotations",
        count(*) FILTER (WHERE workflow = 'ROTATION_PENDING') AS "pendingApprovals"
      FROM lifecycle`;
    const row = rows[0];
    if (!row) return zero;
    return Object.fromEntries(
      Object.keys(zero).map((key) => [key, Number(row[key as keyof LifecycleCounts])]),
    ) as unknown as LifecycleCounts;
  }

  private async scheduled(
    where: Prisma.SecretRotationPolicyWhereInput,
    limit: number,
  ): Promise<ScheduledPolicy[]> {
    const rows = await this.db.secretRotationPolicy.findMany({
      where: { ...where, isEnabled: true, revokedAt: null, secret: { deletedAt: null } },
      select: {
        ...policySelect,
        secret: {
          select: {
            key: true,
            projectId: true,
            environmentId: true,
            environment: {
              select: {
                isProtected: true,
                status: true,
                lifecycleDefaults: {
                  select: { warningDays: true, rotationIntervalDays: true, requireApproval: true },
                },
              },
            },
          },
        },
      },
      orderBy: { id: 'asc' },
      take: limit,
    });
    return rows
      .filter((row) => row.secret.environment.status !== 'ARCHIVED')
      .map(({ secret, ...policy }) => ({
        policy,
        secretKey: secret.key,
        projectId: secret.projectId,
        environmentId: secret.environmentId,
        isProtected: secret.environment.isProtected,
        environmentWarningDays: secret.environment.lifecycleDefaults?.warningDays ?? [],
        environmentIntervalDays: secret.environment.lifecycleDefaults?.rotationIntervalDays ?? null,
        environmentRequiresApproval: secret.environment.lifecycleDefaults?.requireApproval ?? false,
      }));
  }

  /**
   * Policies that asked for automatic rotation and whose interval elapsed or
   * whose known expiry is inside the lead time. Never one that is paused or
   * already has a rotation under way.
   */
  dueAutoRotations(now: Date, expiringBefore: Date, limit: number): Promise<ScheduledPolicy[]> {
    return this.scheduled(
      {
        autoRotate: true,
        mode: 'MANAGED',
        pausedAt: null,
        OR: [{ nextRotationAt: { lte: now } }, { expiresAt: { lte: expiringBefore } }],
        secret: { deletedAt: null, rotations: { none: { status: { in: ACTIVE_ROTATION } } } },
      },
      limit,
    );
  }

  /** Policies with a known expiry ahead, close enough that a threshold may have been reached. */
  expiringPolicies(now: Date, before: Date, limit: number, afterId?: string) {
    return this.scheduled(
      {
        expiresAt: { gt: now, lte: before },
        ...(afterId ? { id: { gt: afterId } } : {}),
      },
      limit,
    );
  }

  newlyExpired(now: Date, limit: number): Promise<ScheduledPolicy[]> {
    return this.scheduled({ expiresAt: { lte: now }, expiredNotifiedAt: null }, limit);
  }

  async users(ids: string[]): Promise<{ id: string; email: string; displayName: string | null }[]> {
    if (ids.length === 0) return [];
    return this.db.user.findMany({ where: { id: { in: ids } }, select: userRef.select });
  }

  /** Which of these people are active members of the workspace. */
  async membersAmong(workspaceId: string, userIds: string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await this.db.workspaceMembership.findMany({
      where: { workspaceId, userId: { in: userIds }, status: 'ACTIVE' },
      select: { userId: true },
    });
    return new Set(rows.map((r) => r.userId));
  }

  /**
   * Policies that inherit their interval follow a change of the environment's
   * default. Counted from the last rotation, or from now when there was none:
   * the age of the stored value says nothing about the credential.
   */
  async rescheduleInherited(
    scope: EnvironmentScope,
    intervalDays: number | null,
    now: Date,
  ): Promise<void> {
    await this.db.$executeRaw`
      UPDATE "secret_rotation_policies" p
      SET "next_rotation_at" = CASE
            WHEN ${intervalDays}::int IS NULL THEN NULL
            ELSE COALESCE(p."last_rotated_at", ${now}::timestamptz) + make_interval(days => ${intervalDays}::int)
          END,
          "updated_at" = ${now}
      FROM "secrets" s
      WHERE s."id" = p."secret_id"
        AND s."environment_id" = ${scope.environmentId}::uuid
        AND p."workspace_id" = ${scope.workspaceId}::uuid
        AND p."interval_days" IS NULL`;
  }

  /** Mappings by id inside one project, with what a person needs to recognise them. */
  async mappings(scope: ProjectScope, ids: string[]) {
    if (ids.length === 0) return [];
    return this.db.integrationEnvironmentMapping.findMany({
      where: { id: { in: ids }, workspaceId: scope.workspaceId, projectId: scope.projectId },
      select: {
        id: true,
        environmentId: true,
        target: true,
        gitBranch: true,
        customEnvironmentSlug: true,
        integrationConnectionId: true,
        integrationConnection: { select: { name: true, provider: true, status: true } },
      },
    });
  }
}

/* ----------------------------------------------------------------- rotations */

const rotationSelect = {
  id: true,
  workspaceId: true,
  projectId: true,
  environmentId: true,
  secretId: true,
  status: true,
  step: true,
  trigger: true,
  mode: true,
  provider: true,
  reason: true,
  requestedById: true,
  requestedBy: userRef,
  changeRequestId: true,
  retryOfId: true,
  attempt: true,
  maxAttempts: true,
  scheduledAt: true,
  startedAt: true,
  finishedAt: true,
  leaseOwner: true,
  cancelRequestedAt: true,
  previousVersionId: true,
  previousVersionNumber: true,
  newVersionId: true,
  newVersionNumber: true,
  stagedVersionId: true,
  replacementExpiresAt: true,
  validationStatus: true,
  externalState: true,
  syncMappingIds: true,
  targets: true,
  acceptDowntime: true,
  waitingFor: true,
  errorCode: true,
  errorMessage: true,
  createdAt: true,
  updatedAt: true,
  secret: { select: { key: true, deletedAt: true } },
  environment: {
    select: { name: true, isProtected: true, project: { select: { name: true } } },
  },
} as const satisfies Prisma.CredentialRotationSelect;

export type RotationRecord = Prisma.CredentialRotationGetPayload<{ select: typeof rotationSelect }>;

export interface RotationAttemptRecord {
  number: number;
  status: CredentialRotationAttemptStatus;
  step: CredentialRotationStep;
  inFlightStep: CredentialRotationStep | null;
  errorCode: string | null;
  startedAt: Date;
  finishedAt: Date | null;
}

/** A replacement sealed for the version it will become. */
export type StagedReplacement = Pick<
  NewSecretVersion,
  | 'id'
  | 'encryptionKeyId'
  | 'kmsKeyVersion'
  | 'envelopeVersion'
  | 'ciphertext'
  | 'iv'
  | 'authTag'
  | 'encryptedDataKey'
>;

export interface NewRotation {
  id: string;
  workspaceId: string;
  projectId: string;
  environmentId: string;
  secretId: string;
  status: 'QUEUED' | 'AWAITING_APPROVAL';
  trigger: CredentialRotationTrigger;
  mode: CredentialRotationMode;
  provider: string | null;
  reason: string | null;
  requestedById: string;
  changeRequestId?: string | null;
  retryOfId?: string | null;
  maxAttempts: number;
  idempotencyKey: string | null;
  syncMappingIds: string[];
  acceptDowntime: boolean;
  staged?: StagedReplacement | null;
  replacementExpiresAt?: Date | null;
  previousVersionId: string | null;
  previousVersionNumber: number | null;
  externalState?: Record<string, unknown>;
}

export interface RotationCheckpoint {
  step?: CredentialRotationStep;
  externalState?: Record<string, unknown>;
  validationStatus?: CredentialValidationStatus | null;
  targets?: unknown[];
  staged?: StagedReplacement;
  replacementExpiresAt?: Date | null;
}

export interface RotationOutcome {
  status: CredentialRotationStatus;
  attemptStatus: CredentialRotationAttemptStatus;
  errorCode: string | null;
  errorMessage: string | null;
  now: Date;
  scheduledAt?: Date;
  waitingFor?: 'SYNC' | 'GRACE_PERIOD';
  /** Keeps the step left in doubt on the attempt's record. */
  keepInFlight?: boolean;
  targets?: unknown[];
  externalState?: Record<string, unknown>;
}

function stagedColumns(staged: StagedReplacement) {
  return {
    stagedVersionId: staged.id,
    ciphertext: staged.ciphertext as Uint8Array<ArrayBuffer>,
    iv: staged.iv as Uint8Array<ArrayBuffer>,
    authTag: staged.authTag as Uint8Array<ArrayBuffer>,
    encryptedDataKey: staged.encryptedDataKey as Uint8Array<ArrayBuffer>,
    algorithm: 'AES_256_GCM' as const,
    envelopeVersion: staged.envelopeVersion,
    encryptionKeyId: staged.encryptionKeyId,
    kmsKeyVersion: staged.kmsKeyVersion,
  };
}

const NO_STAGED = {
  stagedVersionId: null,
  ciphertext: null,
  iv: null,
  authTag: null,
  encryptedDataKey: null,
  algorithm: null,
  envelopeVersion: null,
  encryptionKeyId: null,
  kmsKeyVersion: null,
} as const;

/**
 * The rotation queue. Same contract as the synchronisation queue: claimed with
 * SKIP LOCKED under a lease, and every later write from the worker names that
 * lease, so a worker that lost a rotation can no longer change it.
 */
export class RotationRepository {
  constructor(private readonly db: DbClient) {}

  private row(input: NewRotation): Prisma.CredentialRotationUncheckedCreateInput {
    const { staged, externalState, ...rest } = input;
    return {
      ...rest,
      changeRequestId: input.changeRequestId ?? null,
      retryOfId: input.retryOfId ?? null,
      replacementExpiresAt: input.replacementExpiresAt ?? null,
      externalState: (externalState ?? {}) as Prisma.InputJsonObject,
      ...(staged ? stagedColumns(staged) : {}),
    };
  }

  /** Throws a unique violation while the credential has an active rotation. */
  async create(input: NewRotation): Promise<void> {
    await this.db.credentialRotation.create({ data: this.row(input) });
  }

  /** For the scheduler: a slot that already ran, or a busy credential, is not an error. */
  async createIfAbsent(input: NewRotation): Promise<boolean> {
    const result = await this.db.credentialRotation.createMany({
      data: [this.row(input)],
      skipDuplicates: true,
    });
    return result.count === 1;
  }

  async attachChangeRequest(id: string, changeRequestId: string): Promise<void> {
    await this.db.credentialRotation.update({ where: { id }, data: { changeRequestId } });
  }

  /**
   * Takes the next eligible rotation, or the named one. A rotation resumed
   * from WAITING continues its attempt; anything else starts a new one.
   */
  async claim(input: {
    workerId: string;
    now: Date;
    leaseSeconds: number;
    rotationId?: string;
  }): Promise<string | null> {
    const expires = new Date(input.now.getTime() + input.leaseSeconds * 1000);
    const only = input.rotationId ?? null;
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      WITH next AS (
        SELECT r."id", (r."status"::text = 'WAITING' AND r."attempt" > 0) AS resumed
        FROM "credential_rotations" r
        WHERE r."status"::text IN ('QUEUED', 'RETRY_SCHEDULED', 'WAITING')
          AND r."scheduled_at" <= ${input.now}
          AND (${only}::uuid IS NULL OR r."id" = ${only}::uuid)
        ORDER BY r."scheduled_at", r."id"
        FOR UPDATE OF r SKIP LOCKED
        LIMIT 1
      ), claimed AS (
        UPDATE "credential_rotations" r
        SET "status" = 'RUNNING',
            "attempt" = r."attempt" + CASE WHEN next.resumed THEN 0 ELSE 1 END,
            "waiting_for" = NULL,
            "lease_owner" = ${input.workerId},
            "lease_expires_at" = ${expires},
            "heartbeat_at" = ${input.now},
            "started_at" = COALESCE(r."started_at", ${input.now}),
            "finished_at" = NULL,
            "updated_at" = ${input.now}
        FROM next WHERE r."id" = next."id"
        RETURNING r."id", r."workspace_id", r."attempt", r."step", next.resumed
      ), attempt AS (
        INSERT INTO "credential_rotation_attempts"
          ("id", "workspace_id", "rotation_id", "number", "worker_id", "step", "started_at")
        SELECT gen_random_uuid(), c."workspace_id", c."id", c."attempt", ${input.workerId}, c."step", ${input.now}
        FROM claimed c WHERE NOT c.resumed
      ), continued AS (
        UPDATE "credential_rotation_attempts" a
        SET "status" = 'RUNNING', "finished_at" = NULL
        FROM claimed c
        WHERE c.resumed AND a."rotation_id" = c."id" AND a."number" = c."attempt"
      )
      SELECT "id" FROM claimed`;
    return rows[0]?.id ?? null;
  }

  async byId(id: string): Promise<RotationRecord | null> {
    return this.db.credentialRotation.findUnique({ where: { id }, select: rotationSelect });
  }

  async get(scope: EnvironmentScope, id: string): Promise<RotationRecord | null> {
    return this.db.credentialRotation.findFirst({
      where: { id, workspaceId: scope.workspaceId, environmentId: scope.environmentId },
      select: rotationSelect,
    });
  }

  async attempts(rotationId: string): Promise<RotationAttemptRecord[]> {
    return this.db.credentialRotationAttempt.findMany({
      where: { rotationId },
      orderBy: { number: 'asc' },
      select: {
        number: true,
        status: true,
        step: true,
        inFlightStep: true,
        errorCode: true,
        startedAt: true,
        finishedAt: true,
      },
    });
  }

  async activeForSecret(secretId: string): Promise<RotationRecord | null> {
    return this.db.credentialRotation.findFirst({
      where: { secretId, status: { in: ACTIVE_ROTATION } },
      select: rotationSelect,
    });
  }

  async list(
    scope: EnvironmentScope,
    filter: { secretId?: string | undefined; status?: CredentialRotationStatus | undefined },
    page: { skip: number; take: number },
  ): Promise<{ items: RotationRecord[]; total: number }> {
    const where = {
      workspaceId: scope.workspaceId,
      environmentId: scope.environmentId,
      ...(filter.secretId ? { secretId: filter.secretId } : {}),
      ...(filter.status ? { status: filter.status } : {}),
    };
    const [items, total] = await Promise.all([
      this.db.credentialRotation.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: page.skip,
        take: page.take,
        select: rotationSelect,
      }),
      this.db.credentialRotation.count({ where }),
    ]);
    return { items, total };
  }

  /** The staged replacement in the two shapes its readers need, or null when none is held. */
  async staged(
    id: string,
  ): Promise<{ version: StagedReplacement; stored: StoredSecretVersion } | null> {
    const row = await this.db.credentialRotation.findUnique({
      where: { id },
      select: {
        stagedVersionId: true,
        ciphertext: true,
        iv: true,
        authTag: true,
        encryptedDataKey: true,
        algorithm: true,
        envelopeVersion: true,
        encryptionKeyId: true,
        kmsKeyVersion: true,
        encryptionKey: { select: { kmsProvider: true, kmsKeyRef: true } },
      },
    });
    if (
      !row?.stagedVersionId ||
      !row.ciphertext ||
      !row.iv ||
      !row.authTag ||
      !row.encryptedDataKey ||
      !row.encryptionKeyId ||
      !row.encryptionKey ||
      row.envelopeVersion === null ||
      !row.algorithm
    ) {
      return null;
    }
    const bytes = {
      ciphertext: Buffer.from(row.ciphertext),
      iv: Buffer.from(row.iv),
      authTag: Buffer.from(row.authTag),
      encryptedDataKey: Buffer.from(row.encryptedDataKey),
    };
    return {
      version: {
        id: row.stagedVersionId,
        encryptionKeyId: row.encryptionKeyId,
        kmsKeyVersion: row.kmsKeyVersion ?? '',
        envelopeVersion: row.envelopeVersion,
        ...bytes,
      },
      stored: {
        versionId: row.stagedVersionId,
        versionNumber: 0,
        envelopeVersion: row.envelopeVersion,
        algorithm: row.algorithm,
        kmsProvider: row.encryptionKey.kmsProvider,
        kmsKeyRef: row.encryptionKey.kmsKeyRef,
        kmsKeyVersion: row.kmsKeyVersion,
        ...bytes,
      },
    };
  }

  /** Renews the lease. Null means the rotation is no longer this worker's. */
  async heartbeat(
    id: string,
    workerId: string,
    now: Date,
    leaseSeconds: number,
  ): Promise<{ cancelRequested: boolean } | null> {
    const held = await this.db.credentialRotation.updateMany({
      where: { id, leaseOwner: workerId, status: 'RUNNING' },
      data: {
        leaseExpiresAt: new Date(now.getTime() + leaseSeconds * 1000),
        heartbeatAt: now,
      },
    });
    if (held.count !== 1) return null;
    const row = await this.db.credentialRotation.findUnique({
      where: { id },
      select: { cancelRequestedAt: true },
    });
    return { cancelRequested: Boolean(row?.cancelRequestedAt) };
  }

  /** Written before a provider call, so a crash leaves a record of the step in doubt. */
  async setInFlight(
    rotationId: string,
    attempt: number,
    step: CredentialRotationStep | null,
  ): Promise<void> {
    await this.db.credentialRotationAttempt.update({
      where: { rotationId_number: { rotationId, number: attempt } },
      data: { inFlightStep: step },
    });
  }

  /** Records progress, only while this worker still holds the rotation. */
  async checkpoint(id: string, workerId: string, patch: RotationCheckpoint): Promise<boolean> {
    const result = await this.db.credentialRotation.updateMany({
      where: { id, leaseOwner: workerId, status: 'RUNNING' },
      data: {
        ...(patch.step ? { step: patch.step } : {}),
        ...(patch.externalState
          ? { externalState: patch.externalState as Prisma.InputJsonObject }
          : {}),
        ...(patch.validationStatus === undefined
          ? {}
          : { validationStatus: patch.validationStatus }),
        ...(patch.targets ? { targets: patch.targets as Prisma.InputJsonArray } : {}),
        ...(patch.staged ? stagedColumns(patch.staged) : {}),
        ...(patch.replacementExpiresAt === undefined
          ? {}
          : { replacementExpiresAt: patch.replacementExpiresAt }),
      },
    });
    return result.count === 1;
  }

  /**
   * The replacement became a secret version: the envelope leaves this row in
   * the same transaction, so it exists in one place only.
   */
  async stored(
    id: string,
    workerId: string,
    input: { newVersionId: string; newVersionNumber: number; step: CredentialRotationStep },
  ): Promise<boolean> {
    const result = await this.db.credentialRotation.updateMany({
      where: { id, leaseOwner: workerId, status: 'RUNNING' },
      data: { ...NO_STAGED, ...input },
    });
    return result.count === 1;
  }

  /** Ends an attempt, conditional on still holding the lease. */
  async finish(
    id: string,
    workerId: string,
    attempt: number,
    outcome: RotationOutcome,
  ): Promise<boolean> {
    const closed = CLOSED_ROTATION.includes(outcome.status);
    const dropStaged = outcome.status === 'FAILED' || outcome.status === 'CANCELLED';
    const result = await this.db.credentialRotation.updateMany({
      where: { id, leaseOwner: workerId, status: 'RUNNING' },
      data: {
        status: outcome.status,
        errorCode: outcome.errorCode,
        errorMessage: outcome.errorMessage,
        leaseOwner: null,
        leaseExpiresAt: null,
        waitingFor: outcome.status === 'WAITING' ? (outcome.waitingFor ?? 'SYNC') : null,
        ...(closed ? { finishedAt: outcome.now } : {}),
        ...(outcome.scheduledAt ? { scheduledAt: outcome.scheduledAt } : {}),
        ...(outcome.targets ? { targets: outcome.targets as Prisma.InputJsonArray } : {}),
        ...(outcome.externalState
          ? { externalState: outcome.externalState as Prisma.InputJsonObject }
          : {}),
        ...(dropStaged ? NO_STAGED : {}),
      },
    });
    if (result.count !== 1) return false;
    const step = await this.db.credentialRotation.findUnique({
      where: { id },
      select: { step: true },
    });
    await this.db.credentialRotationAttempt.update({
      where: { rotationId_number: { rotationId: id, number: attempt } },
      data: {
        status: outcome.attemptStatus,
        step: step?.step ?? 'AUTHORIZE',
        errorCode: outcome.errorCode,
        errorMessage: outcome.errorMessage,
        finishedAt: outcome.now,
        ...(outcome.keepInFlight ? {} : { inFlightStep: null }),
      },
    });
    return true;
  }

  /** Rotations whose worker stopped renewing its lease. */
  async expired(now: Date, limit: number) {
    return this.db.credentialRotation.findMany({
      where: { status: 'RUNNING', leaseExpiresAt: { lt: now } },
      select: { id: true, leaseOwner: true, attempt: true },
      orderBy: { leaseExpiresAt: 'asc' },
      take: limit,
    });
  }

  async inFlightStep(rotationId: string, attempt: number): Promise<CredentialRotationStep | null> {
    const row = await this.db.credentialRotationAttempt.findUnique({
      where: { rotationId_number: { rotationId, number: attempt } },
      select: { inFlightStep: true },
    });
    return row?.inFlightStep ?? null;
  }

  async failedAttempts(rotationId: string): Promise<number> {
    return this.db.credentialRotationAttempt.count({
      where: { rotationId, status: { in: ['FAILED', 'ABANDONED'] } },
    });
  }

  async approvalReleased(id: string, now: Date): Promise<boolean> {
    const result = await this.db.credentialRotation.updateMany({
      where: { id, status: 'AWAITING_APPROVAL' },
      data: { status: 'QUEUED', scheduledAt: now },
    });
    return result.count === 1;
  }

  /** Cancels a rotation no worker holds. A running one is asked to stop at its next check. */
  async cancel(
    id: string,
    input: { now: Date; errorCode: string | null; errorMessage: string },
  ): Promise<'cancelled' | 'requested' | 'finished'> {
    const stopped = await this.db.credentialRotation.updateMany({
      where: {
        id,
        status: { in: ['AWAITING_APPROVAL', 'QUEUED', 'RETRY_SCHEDULED'] },
        newVersionId: null,
      },
      data: {
        ...NO_STAGED,
        status: 'CANCELLED',
        finishedAt: input.now,
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
      },
    });
    if (stopped.count === 1) return 'cancelled';
    const asked = await this.db.credentialRotation.updateMany({
      where: { id, status: 'RUNNING', newVersionId: null },
      data: { cancelRequestedAt: input.now },
    });
    return asked.count === 1 ? 'requested' : 'finished';
  }

  /** Puts a partial rotation back in the queue to finish what is left after the stored value. */
  async resumePartial(id: string, now: Date): Promise<boolean> {
    const result = await this.db.credentialRotation.updateMany({
      where: { id, status: 'PARTIAL' },
      data: { status: 'QUEUED', scheduledAt: now, errorCode: null, errorMessage: null },
    });
    return result.count === 1;
  }

  /** Closes a rotation whose provider state a person has looked at. */
  async closeUncertain(id: string, now: Date, errorMessage: string): Promise<boolean> {
    const result = await this.db.credentialRotation.updateMany({
      where: { id, status: 'NEEDS_ATTENTION' },
      data: { ...NO_STAGED, status: 'FAILED', finishedAt: now, errorMessage },
    });
    return result.count === 1;
  }

  /**
   * Rotations waiting for an approval that can no longer come: their request
   * was rejected, cancelled, expired or removed.
   */
  async orphanedApprovals(limit: number): Promise<{ id: string }[]> {
    return this.db.credentialRotation.findMany({
      where: {
        status: 'AWAITING_APPROVAL',
        OR: [
          { changeRequestId: null },
          { changeRequest: { status: { in: ['REJECTED', 'CANCELLED', 'EXPIRED', 'FAILED'] } } },
        ],
      },
      select: { id: true },
      take: limit,
    });
  }

  /** A synchronisation job by its idempotency key, to find one queued before a crash. */
  async syncJobByKey(
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<{ id: string; status: string } | null> {
    return this.db.integrationSyncJob.findUnique({
      where: { workspaceId_idempotencyKey: { workspaceId, idempotencyKey } },
      select: { id: true, status: true },
    });
  }

  async changeRequestOf(
    id: string,
  ): Promise<{ kind: string; status: string; payload: unknown; workspaceId: string } | null> {
    return this.db.changeRequest.findUnique({
      where: { id },
      select: { kind: true, status: true, payload: true, workspaceId: true },
    });
  }

  /** Staged replacements wrapped by a key version; they block its retirement like versions do. */
  stagedEnvelopes(kmsKeyVersion: string): Promise<number> {
    return this.db.credentialRotation.count({
      where: { ciphertext: { not: null }, kmsKeyVersion },
    });
  }

  async failuresByDay(
    workspaceId: string,
    environmentIds: string[],
    since: Date,
  ): Promise<{ day: string; count: number }[]> {
    if (environmentIds.length === 0) return [];
    const rows = await this.db.$queryRaw<{ day: string; count: bigint }[]>`
      SELECT to_char(date_trunc('day', r."finished_at" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
             count(*) AS count
      FROM "credential_rotations" r
      WHERE r."workspace_id" = ${workspaceId}::uuid
        AND r."environment_id" = ANY(${environmentIds}::uuid[])
        AND r."status"::text IN ('FAILED', 'PARTIAL')
        AND r."finished_at" >= ${since}
      GROUP BY 1 ORDER BY 1`;
    return rows.map((r) => ({ day: r.day, count: Number(r.count) }));
  }

  async purgeFinished(before: Date, limit: number): Promise<number> {
    const rows = await this.db.credentialRotation.findMany({
      where: { status: { in: CLOSED_ROTATION }, finishedAt: { lt: before } },
      select: { id: true },
      orderBy: { finishedAt: 'asc' },
      take: limit,
    });
    if (rows.length === 0) return 0;
    const result = await this.db.credentialRotation.deleteMany({
      where: { id: { in: rows.map((r) => r.id) } },
    });
    return result.count;
  }
}

/* -------------------------------------------------------------------- alerts */

const alertSelect = {
  id: true,
  workspaceId: true,
  type: true,
  kind: true,
  severity: true,
  status: true,
  title: true,
  detail: true,
  dedupeKey: true,
  projectId: true,
  project: { select: { id: true, name: true } },
  environmentId: true,
  environment: { select: { id: true, name: true, isProtected: true } },
  secretId: true,
  rotationId: true,
  subject: userRef,
  assigneeId: true,
  assignee: userRef,
  acknowledgedBy: userRef,
  acknowledgedAt: true,
  resolvedAt: true,
  escalatedAt: true,
  occurrences: true,
  firstSeenAt: true,
  lastSeenAt: true,
} as const satisfies Prisma.SecurityAlertSelect;

export type SecurityAlertRecord = Prisma.SecurityAlertGetPayload<{ select: typeof alertSelect }>;

export interface NewSecurityAlert {
  id: string;
  workspaceId: string;
  type: string;
  kind: SecurityAlertKind;
  severity: SecurityAlertSeverity;
  title: string;
  detail: Record<string, string | number | null>;
  dedupeKey: string;
  projectId?: string | null;
  environmentId?: string | null;
  secretId?: string | null;
  rotationId?: string | null;
  subjectUserId?: string | null;
  now: Date;
}

export interface SecurityAlertFilter {
  status?: SecurityAlertStatus | undefined;
  severity?: SecurityAlertSeverity | undefined;
  kind?: SecurityAlertKind | undefined;
  type?: string | undefined;
  projectId?: string | undefined;
  environmentId?: string | undefined;
  assigneeId?: string | undefined;
}

export interface DetectionRuleRecord {
  workspaceId: string;
  key: string;
  enabled: boolean;
  threshold: number;
  windowMinutes: number;
  severity: SecurityAlertSeverity;
}

/** One actor's matching audit events in a window. */
export interface AuditGroup {
  workspaceId: string | null;
  actorUserId: string | null;
  actorServiceIdentityId: string | null;
  projectId: string | null;
  environmentId: string | null;
  count: number;
  lastAt: Date;
}

export class SecurityAlertRepository {
  constructor(private readonly db: DbClient) {}

  /**
   * Records an alert once per dedupe key. A repeat of an open alert refreshes
   * what it reports and, with `countRepeat`, counts as another occurrence; a
   * resolved alert is left as it was.
   */
  async raise(
    alert: NewSecurityAlert,
    countRepeat: boolean,
  ): Promise<{ id: string; created: boolean }> {
    const rows = await this.db.$queryRaw<{ id: string; created: boolean }[]>`
      INSERT INTO "security_alerts"
        ("id", "workspace_id", "type", "kind", "severity", "title", "detail", "dedupe_key",
         "project_id", "environment_id", "secret_id", "rotation_id", "subject_user_id",
         "first_seen_at", "last_seen_at", "created_at", "updated_at")
      VALUES
        (${alert.id}::uuid, ${alert.workspaceId}::uuid, ${alert.type},
         ${alert.kind}::"SecurityAlertKind", ${alert.severity}::"SecurityAlertSeverity",
         ${alert.title}, ${JSON.stringify(alert.detail)}::jsonb, ${alert.dedupeKey},
         ${alert.projectId ?? null}::uuid, ${alert.environmentId ?? null}::uuid,
         ${alert.secretId ?? null}::uuid, ${alert.rotationId ?? null}::uuid,
         ${alert.subjectUserId ?? null}::uuid, ${alert.now}, ${alert.now}, ${alert.now}, ${alert.now})
      ON CONFLICT ("workspace_id", "dedupe_key") DO UPDATE
        SET "detail" = EXCLUDED."detail",
            "last_seen_at" = EXCLUDED."last_seen_at",
            "occurrences" = "security_alerts"."occurrences" + ${countRepeat ? 1 : 0},
            "updated_at" = EXCLUDED."updated_at"
        WHERE "security_alerts"."status" <> 'RESOLVED'
      RETURNING "id", (xmax = 0) AS created`;
    const row = rows[0];
    if (row) return row;
    const existing = await this.db.securityAlert.findUniqueOrThrow({
      where: {
        workspaceId_dedupeKey: { workspaceId: alert.workspaceId, dedupeKey: alert.dedupeKey },
      },
      select: { id: true },
    });
    return { id: existing.id, created: false };
  }

  private where(scope: WorkspaceScope, filter: SecurityAlertFilter) {
    return {
      workspaceId: scope.workspaceId,
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.severity ? { severity: filter.severity } : {}),
      ...(filter.kind ? { kind: filter.kind } : {}),
      ...(filter.type ? { type: filter.type } : {}),
      ...(filter.projectId ? { projectId: filter.projectId } : {}),
      ...(filter.environmentId ? { environmentId: filter.environmentId } : {}),
      ...(filter.assigneeId ? { assigneeId: filter.assigneeId } : {}),
    } satisfies Prisma.SecurityAlertWhereInput;
  }

  async list(
    scope: WorkspaceScope,
    filter: SecurityAlertFilter,
    page: { skip: number; take: number },
  ): Promise<{ items: SecurityAlertRecord[]; total: number }> {
    const where = this.where(scope, filter);
    const [items, total] = await Promise.all([
      this.db.securityAlert.findMany({
        where,
        orderBy: [{ lastSeenAt: 'desc' }, { id: 'desc' }],
        skip: page.skip,
        take: page.take,
        select: alertSelect,
      }),
      this.db.securityAlert.count({ where }),
    ]);
    return { items, total };
  }

  async get(scope: WorkspaceScope, id: string): Promise<SecurityAlertRecord | null> {
    return this.db.securityAlert.findFirst({
      where: { id, workspaceId: scope.workspaceId },
      select: alertSelect,
    });
  }

  async acknowledge(scope: WorkspaceScope, id: string, userId: string, now: Date) {
    const result = await this.db.securityAlert.updateMany({
      where: { id, workspaceId: scope.workspaceId, status: 'OPEN' },
      data: { status: 'ACKNOWLEDGED', acknowledgedById: userId, acknowledgedAt: now },
    });
    return result.count === 1;
  }

  async resolve(scope: WorkspaceScope, id: string, userId: string, now: Date): Promise<boolean> {
    const result = await this.db.securityAlert.updateMany({
      where: { id, workspaceId: scope.workspaceId, status: { in: ['OPEN', 'ACKNOWLEDGED'] } },
      data: { status: 'RESOLVED', resolvedById: userId, resolvedAt: now },
    });
    return result.count === 1;
  }

  async assign(scope: WorkspaceScope, id: string, assigneeId: string | null): Promise<boolean> {
    const result = await this.db.securityAlert.updateMany({
      where: { id, workspaceId: scope.workspaceId, status: { not: 'RESOLVED' } },
      data: { assigneeId },
    });
    return result.count === 1;
  }

  async counts(scope: WorkspaceScope) {
    const [byStatus, bySeverity] = await Promise.all([
      this.db.securityAlert.groupBy({
        by: ['status'],
        where: { workspaceId: scope.workspaceId },
        _count: { _all: true },
      }),
      this.db.securityAlert.groupBy({
        by: ['severity'],
        where: { workspaceId: scope.workspaceId, status: { not: 'RESOLVED' } },
        _count: { _all: true },
      }),
    ]);
    return {
      byStatus: new Map(byStatus.map((r) => [r.status, r._count._all])),
      bySeverity: new Map(bySeverity.map((r) => [r.severity, r._count._all])),
    };
  }

  /** Open alerts nobody acknowledged for `afterHours`, or for the policy's own limit when it has one. */
  async dueEscalation(now: Date, afterHours: number, limit: number) {
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      SELECT a."id" FROM "security_alerts" a
      LEFT JOIN "secret_rotation_policies" p ON p."secret_id" = a."secret_id"
      WHERE a."status" = 'OPEN' AND a."escalated_at" IS NULL
        AND a."severity"::text IN ('MEDIUM', 'HIGH', 'CRITICAL')
        AND a."first_seen_at" <= ${now}::timestamptz - make_interval(hours => COALESCE(p."escalate_after_hours", ${afterHours}))
      ORDER BY a."first_seen_at"
      LIMIT ${limit}`;
    if (rows.length === 0) return [];
    return this.db.securityAlert.findMany({
      where: { id: { in: rows.map((r) => r.id) } },
      select: alertSelect,
    });
  }

  async markEscalated(id: string, now: Date): Promise<boolean> {
    const result = await this.db.securityAlert.updateMany({
      where: { id, status: 'OPEN', escalatedAt: null },
      data: { escalatedAt: now },
    });
    return result.count === 1;
  }

  async purgeResolved(before: Date, limit: number): Promise<number> {
    const rows = await this.db.securityAlert.findMany({
      where: { status: 'RESOLVED', resolvedAt: { lt: before } },
      select: { id: true },
      take: limit,
    });
    if (rows.length === 0) return 0;
    const result = await this.db.securityAlert.deleteMany({
      where: { id: { in: rows.map((r) => r.id) } },
    });
    return result.count;
  }

  async rules(workspaceId: string): Promise<DetectionRuleRecord[]> {
    return this.db.securityDetectionRule.findMany({
      where: { workspaceId },
      select: {
        workspaceId: true,
        key: true,
        enabled: true,
        threshold: true,
        windowMinutes: true,
        severity: true,
      },
    });
  }

  /** Every workspace's own settings for one rule, for the monitor. */
  async customRules(key: string): Promise<DetectionRuleRecord[]> {
    return this.db.securityDetectionRule.findMany({
      where: { key },
      select: {
        workspaceId: true,
        key: true,
        enabled: true,
        threshold: true,
        windowMinutes: true,
        severity: true,
      },
    });
  }

  async upsertRule(
    scope: WorkspaceScope,
    key: string,
    data: {
      enabled: boolean;
      threshold: number;
      windowMinutes: number;
      severity: SecurityAlertSeverity;
    },
    userId: string,
  ): Promise<void> {
    await this.db.securityDetectionRule.upsert({
      where: { workspaceId_key: { workspaceId: scope.workspaceId, key } },
      create: { workspaceId: scope.workspaceId, key, ...data, updatedById: userId },
      update: { ...data, updatedById: userId },
    });
  }

  /**
   * Counts matching audit events per actor since `since` and returns the
   * groups at or over the threshold. Reads identifiers and counts only; event
   * metadata is never selected. `only` limits it to one workspace and
   * `except` leaves workspaces out, so custom settings and the defaults are
   * evaluated separately.
   */
  async auditGroups(input: {
    actions: readonly string[];
    outcomes: readonly string[];
    since: Date;
    threshold: number;
    perEnvironment: boolean;
    only?: string;
    except?: string[];
    limit: number;
  }): Promise<AuditGroup[]> {
    const only = input.only ?? null;
    const except = input.except ?? [];
    const environment = input.perEnvironment
      ? Prisma.sql`e."project_id", e."environment_id"`
      : Prisma.sql`NULL::uuid, NULL::uuid`;
    const rows = await this.db.$queryRaw<
      {
        workspace_id: string | null;
        actor_user_id: string | null;
        actor_service_identity_id: string | null;
        project_id: string | null;
        environment_id: string | null;
        count: bigint;
        last_at: Date;
      }[]
    >`
      SELECT e."workspace_id", e."actor_user_id", e."actor_service_identity_id",
             ${environment}, count(*) AS count, max(e."occurred_at") AS last_at
      FROM "audit_events" e
      WHERE e."occurred_at" >= ${input.since}
        AND e."action" = ANY(${[...input.actions]}::text[])
        AND (cardinality(${[...input.outcomes]}::text[]) = 0 OR e."outcome"::text = ANY(${[...input.outcomes]}::text[]))
        AND (e."actor_user_id" IS NOT NULL OR e."actor_service_identity_id" IS NOT NULL)
        AND (${only}::uuid IS NULL OR e."workspace_id" = ${only}::uuid)
        AND (e."workspace_id" IS NULL OR NOT (e."workspace_id" = ANY(${except}::uuid[])))
      GROUP BY 1, 2, 3, 4, 5
      HAVING count(*) >= ${input.threshold}
      ORDER BY count(*) DESC
      LIMIT ${input.limit}`;
    return rows.map((r) => ({
      workspaceId: r.workspace_id,
      actorUserId: r.actor_user_id,
      actorServiceIdentityId: r.actor_service_identity_id,
      projectId: r.project_id,
      environmentId: r.environment_id,
      count: Number(r.count),
      lastAt: r.last_at,
    }));
  }

  /** How often each of these audit actions was recorded per workspace since a time. */
  async auditCountsByWorkspace(input: {
    actions: readonly string[];
    since: Date;
    limit: number;
  }): Promise<{ workspaceId: string; action: string; count: number; lastAt: Date }[]> {
    const rows = await this.db.$queryRaw<
      { workspace_id: string; action: string; count: bigint; last_at: Date }[]
    >`
      SELECT e."workspace_id", e."action", count(*) AS count, max(e."occurred_at") AS last_at
      FROM "audit_events" e
      WHERE e."occurred_at" >= ${input.since}
        AND e."action" = ANY(${[...input.actions]}::text[])
        AND e."workspace_id" IS NOT NULL
      GROUP BY 1, 2
      ORDER BY count(*) DESC
      LIMIT ${input.limit}`;
    return rows.map((r) => ({
      workspaceId: r.workspace_id,
      action: r.action,
      count: Number(r.count),
      lastAt: r.last_at,
    }));
  }

  /** Active members whose workspace role carries a permission. */
  async holdersOf(workspaceId: string, permission: string, limit = 50): Promise<string[]> {
    const rows = await this.db.workspaceMembership.findMany({
      where: {
        workspaceId,
        status: 'ACTIVE',
        role: { permissions: { some: { permission: { key: permission } } } },
      },
      select: { userId: true },
      take: limit,
    });
    return rows.map((r) => r.userId);
  }

  /** The user behind a workspace membership, if it is active. */
  async memberUser(workspaceId: string, membershipId: string): Promise<string | null> {
    const row = await this.db.workspaceMembership.findFirst({
      where: { id: membershipId, workspaceId, status: 'ACTIVE' },
      select: { userId: true },
    });
    return row?.userId ?? null;
  }

  /** Workspaces a person is an active member of, to place events that carry no workspace. */
  async workspacesOf(userId: string): Promise<string[]> {
    const rows = await this.db.workspaceMembership.findMany({
      where: { userId, status: 'ACTIVE', workspace: { archivedAt: null } },
      select: { workspaceId: true },
      take: 20,
    });
    return rows.map((r) => r.workspaceId);
  }

  async auditByDay(
    workspaceId: string,
    input: { actions: readonly string[]; outcomes: readonly string[]; since: Date },
  ): Promise<{ day: string; count: number }[]> {
    const rows = await this.db.$queryRaw<{ day: string; count: bigint }[]>`
      SELECT to_char(date_trunc('day', e."occurred_at" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
             count(*) AS count
      FROM "audit_events" e
      WHERE e."workspace_id" = ${workspaceId}::uuid
        AND e."occurred_at" >= ${input.since}
        AND e."action" = ANY(${[...input.actions]}::text[])
        AND (cardinality(${[...input.outcomes]}::text[]) = 0 OR e."outcome"::text = ANY(${[...input.outcomes]}::text[]))
      GROUP BY 1 ORDER BY 1`;
    return rows.map((r) => ({ day: r.day, count: Number(r.count) }));
  }
}
