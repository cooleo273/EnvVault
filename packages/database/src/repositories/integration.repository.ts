import type { DbClient } from '../client.js';
import type {
  IntegrationHealthStatus,
  IntegrationTarget,
  Prisma,
} from '../generated/prisma/client.js';
import type { ProjectScope } from '../scope.js';
import type { UserRef } from './machine-identity.repository.js';

const userRef = { select: { id: true, email: true, displayName: true } } as const;
const bytes = (b: Buffer) => new Uint8Array(b);

const connectionSelect = {
  id: true,
  provider: true,
  name: true,
  status: true,
  config: true,
  externalAccountId: true,
  credentialCiphertext: true,
  lastSyncedAt: true,
  lastCheckedAt: true,
  lastErrorCode: true,
  healthStatus: true,
  healthFailures: true,
  nextHealthCheckAt: true,
  disconnectedAt: true,
  createdAt: true,
  createdBy: userRef,
} as const;

type ConnectionRow = Prisma.IntegrationConnectionGetPayload<{ select: typeof connectionSelect }>;

export interface IntegrationConnectionRecord {
  id: string;
  provider: 'VERCEL';
  name: string;
  status: 'ACTIVE' | 'DISABLED' | 'ERROR';
  config: Record<string, unknown>;
  externalAccountId: string | null;
  hasCredential: boolean;
  lastSyncedAt: Date | null;
  lastCheckedAt: Date | null;
  lastErrorCode: string | null;
  healthStatus: IntegrationHealthStatus;
  healthFailures: number;
  nextHealthCheckAt: Date | null;
  disconnectedAt: Date | null;
  createdAt: Date;
  createdBy: UserRef | null;
}

/** Envelope columns of a provider credential (same layout as secret_versions). */
export interface StoredCredential {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  encryptedDataKey: Buffer;
  envelopeVersion: number;
  kmsKeyVersion: number;
  encryptionKeyId: string;
  kmsProvider: string;
  kmsKeyRef: string;
}

export interface MappingRecord {
  id: string;
  integrationConnectionId: string;
  environment: { id: string; name: string; isProtected: boolean; deletedAt: Date | null };
  target: IntegrationTarget;
  gitBranch: string | null;
  customEnvironmentId: string | null;
  customEnvironmentSlug: string | null;
  managedVariables: number;
  lastSyncedAt: Date | null;
  createdAt: Date;
}

export interface ManagedVariableRecord {
  key: string;
  providerVariableId: string;
  providerUpdatedAt: bigint;
  secretVersionId: string | null;
}

function toConnection(row: ConnectionRow): IntegrationConnectionRecord {
  const { credentialCiphertext, config, ...rest } = row;
  return {
    ...rest,
    provider: row.provider as 'VERCEL',
    config: (config ?? {}) as Record<string, unknown>,
    hasCredential: credentialCiphertext !== null,
  };
}

/**
 * Deployment integrations: provider connections (with their envelope
 * encrypted credential), environment mappings, the provider variables EnvVault
 * manages, and connection health. Everything a request reaches goes through a
 * project scope, so a connection of another project or workspace is simply not
 * found. Jobs live in SyncJobRepository.
 */
export class IntegrationRepository {
  constructor(private readonly db: DbClient) {}

  /* ------------------------------------------------------------ connections */

  async countConnections(scope: ProjectScope): Promise<number> {
    return this.db.integrationConnection.count({
      where: { workspaceId: scope.workspaceId, projectId: scope.projectId, disconnectedAt: null },
    });
  }

  async createConnection(
    scope: ProjectScope,
    input: {
      id: string;
      name: string;
      externalAccountId: string;
      config: Record<string, unknown>;
      credential: StoredCredential;
      createdById: string;
      checkedAt: Date;
    },
  ): Promise<void> {
    await this.db.integrationConnection.create({
      data: {
        id: input.id,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        provider: 'VERCEL',
        name: input.name,
        externalAccountId: input.externalAccountId,
        config: input.config as Prisma.InputJsonValue,
        createdById: input.createdById,
        lastCheckedAt: input.checkedAt,
        ...this.credentialColumns(input.credential),
      },
    });
  }

  private credentialColumns(credential: StoredCredential) {
    return {
      credentialCiphertext: bytes(credential.ciphertext),
      credentialIv: bytes(credential.iv),
      credentialAuthTag: bytes(credential.authTag),
      credentialEncryptedDataKey: bytes(credential.encryptedDataKey),
      credentialAlgorithm: 'AES_256_GCM' as const,
      credentialEnvelopeVersion: credential.envelopeVersion,
      credentialKmsKeyVersion: credential.kmsKeyVersion,
      encryptionKeyId: credential.encryptionKeyId,
    };
  }

  async listConnections(scope: ProjectScope): Promise<IntegrationConnectionRecord[]> {
    const rows = await this.db.integrationConnection.findMany({
      where: { workspaceId: scope.workspaceId, projectId: scope.projectId },
      select: connectionSelect,
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    return rows.map(toConnection);
  }

  async getConnection(
    scope: ProjectScope,
    id: string,
  ): Promise<IntegrationConnectionRecord | null> {
    const row = await this.db.integrationConnection.findFirst({
      where: { id, workspaceId: scope.workspaceId, projectId: scope.projectId },
      select: connectionSelect,
    });
    return row ? toConnection(row) : null;
  }

  /** The encrypted credential with the key row it was wrapped under, for decryption. */
  async credential(scope: ProjectScope, id: string): Promise<StoredCredential | null> {
    const row = await this.db.integrationConnection.findFirst({
      where: {
        id,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        disconnectedAt: null,
      },
      select: {
        credentialCiphertext: true,
        credentialIv: true,
        credentialAuthTag: true,
        credentialEncryptedDataKey: true,
        credentialEnvelopeVersion: true,
        credentialKmsKeyVersion: true,
        encryptionKey: { select: { id: true, kmsProvider: true, kmsKeyRef: true } },
      },
    });
    if (
      !row?.credentialCiphertext ||
      !row.credentialIv ||
      !row.credentialAuthTag ||
      !row.credentialEncryptedDataKey ||
      row.credentialEnvelopeVersion === null ||
      row.credentialKmsKeyVersion === null ||
      !row.encryptionKey
    ) {
      return null;
    }
    return {
      ciphertext: Buffer.from(row.credentialCiphertext),
      iv: Buffer.from(row.credentialIv),
      authTag: Buffer.from(row.credentialAuthTag),
      encryptedDataKey: Buffer.from(row.credentialEncryptedDataKey),
      envelopeVersion: row.credentialEnvelopeVersion,
      kmsKeyVersion: row.credentialKmsKeyVersion,
      encryptionKeyId: row.encryptionKey.id,
      kmsProvider: row.encryptionKey.kmsProvider,
      kmsKeyRef: row.encryptionKey.kmsKeyRef,
    };
  }

  async replaceCredential(
    scope: ProjectScope,
    id: string,
    credential: StoredCredential,
    now: Date,
  ) {
    const result = await this.db.integrationConnection.updateMany({
      where: {
        id,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        disconnectedAt: null,
      },
      data: {
        ...this.credentialColumns(credential),
        status: 'ACTIVE',
        lastCheckedAt: now,
        lastErrorCode: null,
      },
    });
    return result.count === 1;
  }

  async updateConnection(
    scope: ProjectScope,
    id: string,
    patch: Partial<{
      status: 'ACTIVE' | 'DISABLED' | 'ERROR';
      config: Record<string, unknown>;
      lastCheckedAt: Date;
      lastErrorCode: string | null;
      lastSyncedAt: Date;
      healthStatus: IntegrationHealthStatus;
    }>,
  ): Promise<boolean> {
    const { config, ...rest } = patch;
    const result = await this.db.integrationConnection.updateMany({
      where: {
        id,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        disconnectedAt: null,
      },
      data: { ...rest, ...(config ? { config: config as Prisma.InputJsonValue } : {}) },
    });
    return result.count === 1;
  }

  /** Erases the credential and mappings; the row and its sync history stay. */
  async disconnect(scope: ProjectScope, id: string, now: Date): Promise<boolean> {
    const result = await this.db.integrationConnection.updateMany({
      where: {
        id,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        disconnectedAt: null,
      },
      data: {
        status: 'DISABLED',
        healthStatus: 'DISABLED',
        nextHealthCheckAt: null,
        disconnectedAt: now,
        credentialCiphertext: null,
        credentialIv: null,
        credentialAuthTag: null,
        credentialEncryptedDataKey: null,
        credentialAlgorithm: null,
        credentialEnvelopeVersion: null,
        credentialKmsKeyVersion: null,
        encryptionKeyId: null,
      },
    });
    if (result.count === 1) {
      await this.db.integrationEnvironmentMapping.deleteMany({
        where: { integrationConnectionId: id, workspaceId: scope.workspaceId },
      });
    }
    return result.count === 1;
  }

  /* --------------------------------------------------------------- mappings */

  private readonly mappingSelect = {
    id: true,
    integrationConnectionId: true,
    target: true,
    gitBranch: true,
    customEnvironmentId: true,
    customEnvironmentSlug: true,
    lastSyncedAt: true,
    createdAt: true,
    environment: { select: { id: true, name: true, isProtected: true, deletedAt: true } },
    _count: { select: { managedVariables: true } },
  } as const;

  private toMapping(
    row: Prisma.IntegrationEnvironmentMappingGetPayload<{
      select: IntegrationRepository['mappingSelect'];
    }>,
  ): MappingRecord {
    const { _count, ...rest } = row;
    return { ...rest, managedVariables: _count.managedVariables };
  }

  async countMappings(connectionId: string): Promise<number> {
    return this.db.integrationEnvironmentMapping.count({
      where: { integrationConnectionId: connectionId },
    });
  }

  async createMapping(
    scope: ProjectScope,
    input: {
      connectionId: string;
      environmentId: string;
      target: IntegrationTarget;
      gitBranch: string | null;
      customEnvironmentId: string | null;
      customEnvironmentSlug: string | null;
      createdById: string;
    },
  ): Promise<string> {
    const row = await this.db.integrationEnvironmentMapping.create({
      data: {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        integrationConnectionId: input.connectionId,
        environmentId: input.environmentId,
        target: input.target,
        gitBranch: input.gitBranch,
        customEnvironmentId: input.customEnvironmentId,
        customEnvironmentSlug: input.customEnvironmentSlug,
        createdById: input.createdById,
      },
      select: { id: true },
    });
    return row.id;
  }

  async listMappings(scope: ProjectScope, connectionId: string): Promise<MappingRecord[]> {
    const rows = await this.db.integrationEnvironmentMapping.findMany({
      where: {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        integrationConnectionId: connectionId,
      },
      select: this.mappingSelect,
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => this.toMapping(r));
  }

  async getMapping(
    scope: ProjectScope,
    connectionId: string,
    mappingId: string,
  ): Promise<MappingRecord | null> {
    const row = await this.db.integrationEnvironmentMapping.findFirst({
      where: {
        id: mappingId,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        integrationConnectionId: connectionId,
      },
      select: this.mappingSelect,
    });
    return row ? this.toMapping(row) : null;
  }

  async deleteMapping(scope: ProjectScope, connectionId: string, mappingId: string) {
    const result = await this.db.integrationEnvironmentMapping.deleteMany({
      where: {
        id: mappingId,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        integrationConnectionId: connectionId,
      },
    });
    return result.count === 1;
  }

  async markMappingSynced(mappingId: string, now: Date): Promise<void> {
    await this.db.integrationEnvironmentMapping.update({
      where: { id: mappingId },
      data: { lastSyncedAt: now },
    });
  }

  /* ------------------------------------------------------ managed variables */

  async managedVariables(mappingId: string): Promise<ManagedVariableRecord[]> {
    return this.db.integrationManagedVariable.findMany({
      where: { mappingId },
      select: {
        key: true,
        providerVariableId: true,
        providerUpdatedAt: true,
        secretVersionId: true,
      },
    });
  }

  async recordManaged(
    workspaceId: string,
    mappingId: string,
    input: ManagedVariableRecord & { jobId: string },
  ): Promise<void> {
    const data = {
      providerVariableId: input.providerVariableId,
      providerUpdatedAt: input.providerUpdatedAt,
      secretVersionId: input.secretVersionId,
      lastSyncJobId: input.jobId,
    };
    await this.db.integrationManagedVariable.upsert({
      where: { mappingId_key: { mappingId, key: input.key } },
      create: { workspaceId, mappingId, key: input.key, ...data },
      update: data,
    });
  }

  async forgetManaged(mappingId: string, key: string): Promise<void> {
    await this.db.integrationManagedVariable.deleteMany({ where: { mappingId, key } });
  }

  /* ----------------------------------------------------------------- health */

  async recordHealth(
    scope: { workspaceId: string; projectId: string },
    id: string,
    input: {
      status: IntegrationHealthStatus;
      errorCode: string | null;
      latencyMs: number | null;
      trigger: 'manual' | 'scheduled' | 'rule';
      failures: number;
      nextCheckAt: Date | null;
      connectionStatus?: 'ACTIVE' | 'ERROR';
      now: Date;
    },
  ): Promise<void> {
    await this.db.integrationConnection.updateMany({
      where: {
        id,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        disconnectedAt: null,
      },
      data: {
        healthStatus: input.status,
        healthFailures: input.failures,
        nextHealthCheckAt: input.nextCheckAt,
        lastCheckedAt: input.now,
        lastErrorCode: input.errorCode,
        ...(input.connectionStatus ? { status: input.connectionStatus } : {}),
      },
    });
    await this.db.integrationHealthCheck.create({
      data: {
        workspaceId: scope.workspaceId,
        integrationConnectionId: id,
        status: input.status,
        errorCode: input.errorCode,
        latencyMs: input.latencyMs,
        trigger: input.trigger,
        checkedAt: input.now,
      },
    });
  }

  async healthHistory(connectionId: string, limit: number) {
    return this.db.integrationHealthCheck.findMany({
      where: { integrationConnectionId: connectionId },
      orderBy: [{ checkedAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
  }

  /** Connections whose scheduled check is due. Disabled ones are left alone. */
  async dueForHealthCheck(now: Date, limit: number) {
    return this.db.integrationConnection.findMany({
      where: {
        disconnectedAt: null,
        projectId: { not: null },
        status: { not: 'DISABLED' },
        OR: [{ nextHealthCheckAt: null }, { nextHealthCheckAt: { lte: now } }],
      },
      select: { id: true, workspaceId: true, projectId: true },
      orderBy: { nextHealthCheckAt: { sort: 'asc', nulls: 'first' } },
      take: limit,
    });
  }

  /** Moves a claimed check forward first, so an instance crash cannot make it spin. */
  async deferHealthCheck(id: string, previous: Date | null, next: Date): Promise<boolean> {
    const result = await this.db.integrationConnection.updateMany({
      where: { id, nextHealthCheckAt: previous },
      data: { nextHealthCheckAt: next },
    });
    return result.count === 1;
  }

  async purgeHealthChecks(before: Date, limit: number): Promise<number> {
    const rows = await this.db.integrationHealthCheck.findMany({
      where: { checkedAt: { lt: before } },
      select: { id: true },
      orderBy: { checkedAt: 'asc' },
      take: limit,
    });
    if (rows.length === 0) return 0;
    const result = await this.db.integrationHealthCheck.deleteMany({
      where: { id: { in: rows.map((r) => r.id) } },
    });
    return result.count;
  }

  /* ------------------------------------------------------------------ drift */

  async recordDrift(
    mappingId: string,
    summary: Record<string, number | string>,
    now: Date,
  ): Promise<void> {
    await this.db.integrationEnvironmentMapping.update({
      where: { id: mappingId },
      data: { lastDriftCheckedAt: now, driftSummary: summary },
    });
  }

  /** Stored drift results of the mappings of these environments. Counts by kind, never values. */
  async driftSummaries(workspaceId: string, environmentIds: readonly string[]) {
    if (environmentIds.length === 0) return [];
    return this.db.integrationEnvironmentMapping.findMany({
      where: {
        workspaceId,
        environmentId: { in: [...environmentIds] },
        lastDriftCheckedAt: { not: null },
      },
      orderBy: { lastDriftCheckedAt: 'desc' },
      select: {
        id: true,
        environmentId: true,
        lastDriftCheckedAt: true,
        driftSummary: true,
        integrationConnection: { select: { id: true, name: true } },
      },
    });
  }

  /** A connection found by id alone, for background work that has no caller scope yet. */
  async connectionScope(id: string): Promise<{ workspaceId: string; projectId: string } | null> {
    const row = await this.db.integrationConnection.findUnique({
      where: { id },
      select: { workspaceId: true, projectId: true },
    });
    return row?.projectId ? { workspaceId: row.workspaceId, projectId: row.projectId } : null;
  }
}
