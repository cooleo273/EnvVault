import type { DbClient } from '../client.js';

/**
 * Operator queries for moving envelopes between key providers. Like key
 * maintenance these span every workspace and run from the operator tooling
 * only. They read and write envelope columns; values stay encrypted.
 */
export const ENVELOPE_KINDS = [
  'secret_version',
  'integration_credential',
  'change_request_item',
  'staged_rotation',
] as const;
export type EnvelopeKind = (typeof ENVELOPE_KINDS)[number];

/** One stored envelope of any kind, with the ids its encryption context is built from. */
export interface MigratableEnvelope {
  kind: EnvelopeKind;
  id: string;
  workspaceId: string;
  /** Null for an integration credential, whose context has no project or environment. */
  projectId: string | null;
  environmentId: string | null;
  /** The secret id of the context. Null for an integration credential. */
  secretId: string | null;
  /** The version id of the context. Null for an integration credential. */
  versionId: string | null;
  envelopeVersion: number;
  encryptionKeyId: string;
  kmsProvider: string;
  kmsKeyRef: string;
  kmsKeyVersion: number | null;
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  encryptedDataKey: Buffer;
}

export interface EnvelopeCount {
  kind: EnvelopeKind;
  kmsProvider: string;
  count: number;
}

const keyRef = { select: { kmsProvider: true, kmsKeyRef: true } } as const;
const version = (value: string | number | null): number | null => {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

export class KeyMigrationRepository {
  constructor(private readonly db: DbClient) {}

  /** How many envelopes of each kind each provider still wraps. */
  async counts(): Promise<EnvelopeCount[]> {
    const rows = await this.db.$queryRaw<{ kind: EnvelopeKind; provider: string; n: bigint }[]>`
      SELECT 'secret_version' AS kind, k."kms_provider" AS provider, count(*) AS n
        FROM "secret_versions" v JOIN "encryption_keys" k ON k."id" = v."encryption_key_id"
        GROUP BY 2
      UNION ALL
      SELECT 'integration_credential', k."kms_provider", count(*)
        FROM "integration_connections" c JOIN "encryption_keys" k ON k."id" = c."encryption_key_id"
        WHERE c."credential_ciphertext" IS NOT NULL GROUP BY 2
      UNION ALL
      SELECT 'change_request_item', k."kms_provider", count(*)
        FROM "change_request_items" i JOIN "encryption_keys" k ON k."id" = i."encryption_key_id"
        WHERE i."ciphertext" IS NOT NULL GROUP BY 2
      UNION ALL
      SELECT 'staged_rotation', k."kms_provider", count(*)
        FROM "credential_rotations" r JOIN "encryption_keys" k ON k."id" = r."encryption_key_id"
        WHERE r."ciphertext" IS NOT NULL GROUP BY 2`;
    return rows.map((r) => ({ kind: r.kind, kmsProvider: r.provider, count: Number(r.n) }));
  }

  /** One page of envelopes a provider wraps, in id order. Pass the last id back for the next page. */
  async page(
    kind: EnvelopeKind,
    kmsProvider: string,
    limit: number,
    afterId?: string,
    /** Only envelopes of this workspace, and optionally only those not on this key row. */
    within?: { workspaceId: string; notEncryptionKeyId?: string },
  ): Promise<MigratableEnvelope[]> {
    const cursor = {
      ...(afterId ? { id: { gt: afterId } } : {}),
      ...(within ? { workspaceId: within.workspaceId } : {}),
      ...(within?.notEncryptionKeyId
        ? { encryptionKeyId: { not: within.notEncryptionKeyId } }
        : {}),
    };
    const paging = { orderBy: { id: 'asc' as const }, take: limit };
    switch (kind) {
      case 'secret_version': {
        const rows = await this.db.secretVersion.findMany({
          where: { ...cursor, encryptionKey: { kmsProvider } },
          ...paging,
          select: {
            id: true,
            workspaceId: true,
            secretId: true,
            envelopeVersion: true,
            encryptionKeyId: true,
            kmsKeyVersion: true,
            ciphertext: true,
            iv: true,
            authTag: true,
            encryptedDataKey: true,
            encryptionKey: keyRef,
            secret: { select: { projectId: true, environmentId: true } },
          },
        });
        return rows.map((r) => ({
          kind,
          id: r.id,
          workspaceId: r.workspaceId,
          projectId: r.secret.projectId,
          environmentId: r.secret.environmentId,
          secretId: r.secretId,
          versionId: r.id,
          envelopeVersion: r.envelopeVersion,
          encryptionKeyId: r.encryptionKeyId,
          kmsProvider: r.encryptionKey.kmsProvider,
          kmsKeyRef: r.encryptionKey.kmsKeyRef,
          kmsKeyVersion: version(r.kmsKeyVersion),
          ciphertext: Buffer.from(r.ciphertext),
          iv: Buffer.from(r.iv),
          authTag: Buffer.from(r.authTag),
          encryptedDataKey: Buffer.from(r.encryptedDataKey),
        }));
      }
      case 'integration_credential': {
        const rows = await this.db.integrationConnection.findMany({
          where: {
            ...cursor,
            credentialCiphertext: { not: null },
            encryptionKey: { kmsProvider },
          },
          ...paging,
          select: {
            id: true,
            workspaceId: true,
            credentialEnvelopeVersion: true,
            encryptionKeyId: true,
            credentialKmsKeyVersion: true,
            credentialCiphertext: true,
            credentialIv: true,
            credentialAuthTag: true,
            credentialEncryptedDataKey: true,
            encryptionKey: keyRef,
          },
        });
        return rows.flatMap((r) =>
          r.encryptionKey &&
          r.encryptionKeyId &&
          r.credentialCiphertext &&
          r.credentialIv &&
          r.credentialAuthTag &&
          r.credentialEncryptedDataKey
            ? [
                {
                  kind,
                  id: r.id,
                  workspaceId: r.workspaceId,
                  projectId: null,
                  environmentId: null,
                  secretId: null,
                  versionId: null,
                  envelopeVersion: r.credentialEnvelopeVersion ?? 1,
                  encryptionKeyId: r.encryptionKeyId,
                  kmsProvider: r.encryptionKey.kmsProvider,
                  kmsKeyRef: r.encryptionKey.kmsKeyRef,
                  kmsKeyVersion: version(r.credentialKmsKeyVersion),
                  ciphertext: Buffer.from(r.credentialCiphertext),
                  iv: Buffer.from(r.credentialIv),
                  authTag: Buffer.from(r.credentialAuthTag),
                  encryptedDataKey: Buffer.from(r.credentialEncryptedDataKey),
                },
              ]
            : [],
        );
      }
      case 'change_request_item': {
        const rows = await this.db.changeRequestItem.findMany({
          where: { ...cursor, ciphertext: { not: null }, encryptionKey: { kmsProvider } },
          ...paging,
          select: {
            id: true,
            workspaceId: true,
            secretId: true,
            envelopeVersion: true,
            encryptionKeyId: true,
            kmsKeyVersion: true,
            ciphertext: true,
            iv: true,
            authTag: true,
            encryptedDataKey: true,
            encryptionKey: keyRef,
            changeRequest: { select: { projectId: true, environmentId: true } },
          },
        });
        return rows.flatMap((r) =>
          r.encryptionKey &&
          r.encryptionKeyId &&
          r.ciphertext &&
          r.iv &&
          r.authTag &&
          r.encryptedDataKey
            ? [
                {
                  kind,
                  id: r.id,
                  workspaceId: r.workspaceId,
                  projectId: r.changeRequest.projectId,
                  environmentId: r.changeRequest.environmentId,
                  // A proposed new variable has no secret yet and is bound to its own item id.
                  secretId: r.secretId ?? r.id,
                  versionId: r.id,
                  envelopeVersion: r.envelopeVersion ?? 1,
                  encryptionKeyId: r.encryptionKeyId,
                  kmsProvider: r.encryptionKey.kmsProvider,
                  kmsKeyRef: r.encryptionKey.kmsKeyRef,
                  kmsKeyVersion: version(r.kmsKeyVersion),
                  ciphertext: Buffer.from(r.ciphertext),
                  iv: Buffer.from(r.iv),
                  authTag: Buffer.from(r.authTag),
                  encryptedDataKey: Buffer.from(r.encryptedDataKey),
                },
              ]
            : [],
        );
      }
      case 'staged_rotation': {
        const rows = await this.db.credentialRotation.findMany({
          where: { ...cursor, ciphertext: { not: null }, encryptionKey: { kmsProvider } },
          ...paging,
          select: {
            id: true,
            workspaceId: true,
            projectId: true,
            environmentId: true,
            secretId: true,
            stagedVersionId: true,
            envelopeVersion: true,
            encryptionKeyId: true,
            kmsKeyVersion: true,
            ciphertext: true,
            iv: true,
            authTag: true,
            encryptedDataKey: true,
            encryptionKey: keyRef,
          },
        });
        return rows.flatMap((r) =>
          r.encryptionKey &&
          r.encryptionKeyId &&
          r.stagedVersionId &&
          r.ciphertext &&
          r.iv &&
          r.authTag &&
          r.encryptedDataKey
            ? [
                {
                  kind,
                  id: r.id,
                  workspaceId: r.workspaceId,
                  projectId: r.projectId,
                  environmentId: r.environmentId,
                  secretId: r.secretId,
                  versionId: r.stagedVersionId,
                  envelopeVersion: r.envelopeVersion ?? 1,
                  encryptionKeyId: r.encryptionKeyId,
                  kmsProvider: r.encryptionKey.kmsProvider,
                  kmsKeyRef: r.encryptionKey.kmsKeyRef,
                  kmsKeyVersion: version(r.kmsKeyVersion),
                  ciphertext: Buffer.from(r.ciphertext),
                  iv: Buffer.from(r.iv),
                  authTag: Buffer.from(r.authTag),
                  encryptedDataKey: Buffer.from(r.encryptedDataKey),
                },
              ]
            : [],
        );
      }
    }
  }

  /**
   * Points one envelope at another key: its wrapped data key, key row and key
   * version change together, and only if it still holds the wrapped key that
   * was read (compare and set). Returns false when someone else changed it
   * first. Nothing else in the row is written; the ciphertext cannot be, the
   * immutability triggers refuse it.
   */
  async move(
    envelope: Pick<MigratableEnvelope, 'kind' | 'id' | 'encryptionKeyId' | 'encryptedDataKey'>,
    next: { encryptionKeyId: string; kmsKeyVersion: number; encryptedDataKey: Buffer },
    now = new Date(),
  ): Promise<boolean> {
    const held = { equals: new Uint8Array(envelope.encryptedDataKey) };
    const wrapped = new Uint8Array(next.encryptedDataKey);
    const same = { id: envelope.id, encryptionKeyId: envelope.encryptionKeyId };
    const key = { encryptionKeyId: next.encryptionKeyId };
    let count: number;
    switch (envelope.kind) {
      case 'secret_version':
        ({ count } = await this.db.secretVersion.updateMany({
          where: { ...same, encryptedDataKey: held },
          data: {
            ...key,
            kmsKeyVersion: String(next.kmsKeyVersion),
            encryptedDataKey: wrapped,
            rewrappedAt: now,
          },
        }));
        break;
      case 'integration_credential':
        ({ count } = await this.db.integrationConnection.updateMany({
          where: { ...same, credentialEncryptedDataKey: held },
          data: {
            ...key,
            credentialKmsKeyVersion: next.kmsKeyVersion,
            credentialEncryptedDataKey: wrapped,
          },
        }));
        break;
      case 'change_request_item':
        ({ count } = await this.db.changeRequestItem.updateMany({
          where: { ...same, encryptedDataKey: held },
          data: { ...key, kmsKeyVersion: String(next.kmsKeyVersion), encryptedDataKey: wrapped },
        }));
        break;
      case 'staged_rotation':
        ({ count } = await this.db.credentialRotation.updateMany({
          where: { ...same, encryptedDataKey: held },
          data: { ...key, kmsKeyVersion: String(next.kmsKeyVersion), encryptedDataKey: wrapped },
        }));
        break;
    }
    return count === 1;
  }

  /** Envelopes of one workspace that an older version of its key still wraps. */
  async countNotOnKey(workspaceId: string, kmsProvider: string, keyRowId: string): Promise<number> {
    const rows = await this.db.$queryRaw<{ n: bigint }[]>`
      SELECT (
        (SELECT count(*) FROM "secret_versions" v JOIN "encryption_keys" k ON k."id" = v."encryption_key_id"
          WHERE v."workspace_id" = ${workspaceId}::uuid AND k."kms_provider" = ${kmsProvider} AND k."id" <> ${keyRowId}::uuid)
        + (SELECT count(*) FROM "integration_connections" c JOIN "encryption_keys" k ON k."id" = c."encryption_key_id"
          WHERE c."workspace_id" = ${workspaceId}::uuid AND c."credential_ciphertext" IS NOT NULL
            AND k."kms_provider" = ${kmsProvider} AND k."id" <> ${keyRowId}::uuid)
        + (SELECT count(*) FROM "change_request_items" i JOIN "encryption_keys" k ON k."id" = i."encryption_key_id"
          WHERE i."workspace_id" = ${workspaceId}::uuid AND i."ciphertext" IS NOT NULL
            AND k."kms_provider" = ${kmsProvider} AND k."id" <> ${keyRowId}::uuid)
        + (SELECT count(*) FROM "credential_rotations" r JOIN "encryption_keys" k ON k."id" = r."encryption_key_id"
          WHERE r."workspace_id" = ${workspaceId}::uuid AND r."ciphertext" IS NOT NULL
            AND k."kms_provider" = ${kmsProvider} AND k."id" <> ${keyRowId}::uuid)
      ) AS n`;
    return Number(rows[0]?.n ?? 0);
  }
}
