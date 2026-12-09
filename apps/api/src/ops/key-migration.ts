import {
  isCryptoError,
  type KeyManagementProvider,
  KEK_PROVIDER_ID,
  LOCAL_PROVIDER_ID,
  MigratingKeyProvider,
  readKeyringFile,
  SecretCipher,
  type SecretEnvelope,
} from '@envvault/crypto';
import {
  createAuthorizedWorkspaceScope,
  createRepositories,
  ENVELOPE_KINDS,
  type EnvelopeKind,
  type MigratableEnvelope,
  withTransaction,
} from '@envvault/database';
import { loadEncryption } from '../encryption/encryption.config.js';
import { type OpsContext, OpsError } from './context.js';

/** Where data keys are moved to: workspace keys, or back to the local keyring. */
export type MigrationTarget = typeof KEK_PROVIDER_ID | typeof LOCAL_PROVIDER_ID;

export interface MigrationReport {
  target: MigrationTarget;
  /** Envelopes still wrapped by the other provider, per kind, before the run. */
  pending: Record<EnvelopeKind, number>;
  processed: number;
  moved: number;
  skippedConcurrent: number;
  failed: { kind: EnvelopeKind; id: string; code: string }[];
  interrupted: boolean;
}

export interface MigrationOptions {
  to: MigrationTarget;
  dryRun: boolean;
  batchSize: number;
  maxFailures?: number | undefined;
  signal?: AbortSignal | undefined;
  /** Called after every envelope; tests use it to stop a run part way. */
  onItem?: (report: Readonly<MigrationReport>) => void;
}

const MAX_LISTED_FAILURES = 50;

interface MigrationKeys {
  /** Reads both providers and writes with the workspace keys. */
  forward: KeyManagementProvider;
  /** Reads both providers and writes with the local keyring. */
  reverse: KeyManagementProvider;
  close(): void;
}

/**
 * Both providers, as a migration needs them. Possible only before cut over:
 * the root provider must answer, and the old keyring must still be named.
 */
async function migrationKeys(ops: OpsContext): Promise<MigrationKeys> {
  const { env } = ops;
  if (env.ENCRYPTION_PROVIDER !== 'openbao' || !env.ENCRYPTION_LEGACY_KEYRING_FILE) {
    throw new OpsError(
      'This command needs ENCRYPTION_PROVIDER=openbao and ENCRYPTION_LEGACY_KEYRING_FILE. After cut over there is no keyring to migrate from or to.',
    );
  }
  const runtime = await loadEncryption(env);
  if (runtime.status !== 'ready' || !runtime.workspaceKeys) {
    throw new OpsError('Workspace keys are not configured');
  }
  if (runtime.workspaceKeys.startupProblem) {
    throw new OpsError(
      `The key provider did not pass its check (${runtime.workspaceKeys.startupProblem}). Nothing was changed.`,
    );
  }
  runtime.workspaceKeys.attach(ops.db);
  const path = env.ENCRYPTION_LEGACY_KEYRING_FILE;
  const local = ops.provider(await readKeyringFile(path), path);
  const { cache } = runtime.workspaceKeys;
  return {
    forward: new MigratingKeyProvider(cache, [local]),
    reverse: new MigratingKeyProvider(local, [cache]),
    close: () => {
      cache.destroy();
      local.destroy();
    },
  };
}

function envelopeOf(row: MigratableEnvelope): SecretEnvelope {
  if (row.kmsKeyVersion === null || row.kmsKeyVersion < 1) {
    throw new OpsError('row has no key version');
  }
  return {
    formatVersion: row.envelopeVersion,
    algorithm: 'AES-256-GCM',
    providerId: row.kmsProvider,
    keyId: row.kmsKeyRef,
    keyVersion: row.kmsKeyVersion,
    wrappedKey: row.encryptedDataKey,
    nonce: row.iv,
    ciphertext: row.ciphertext,
    tag: row.authTag,
  };
}

function secretContext(row: MigratableEnvelope) {
  if (!row.projectId || !row.environmentId || !row.secretId || !row.versionId) {
    throw new OpsError('row has no encryption context');
  }
  return {
    workspaceId: row.workspaceId.toLowerCase(),
    projectId: row.projectId.toLowerCase(),
    environmentId: row.environmentId.toLowerCase(),
    secretId: row.secretId.toLowerCase(),
    secretVersionId: row.versionId.toLowerCase(),
  };
}

const credentialContext = (row: MigratableEnvelope) => ({
  workspaceId: row.workspaceId.toLowerCase(),
  connectionId: row.id.toLowerCase(),
});

function failureCode(error: unknown): string {
  if (isCryptoError(error)) return error.code;
  if (error instanceof OpsError) return 'MALFORMED_ROW';
  return 'UNKNOWN';
}

async function recordEvent(
  ops: OpsContext,
  action: string,
  outcome: 'SUCCESS' | 'FAILURE',
  metadata: Record<string, string | number | boolean | string[] | null>,
): Promise<void> {
  try {
    await createRepositories(ops.db).audit.appendSystem({
      action,
      outcome,
      resourceType: 'encryption_key',
      metadata,
    });
  } catch {
    ops.io.err(`Warning: the ${action} event could not be recorded in the audit log.`);
  }
}

function emptyCounts(): Record<EnvelopeKind, number> {
  return {
    secret_version: 0,
    integration_credential: 0,
    change_request_item: 0,
    staged_rotation: 0,
  };
}

/**
 * Moves data keys from one provider to the other. Each envelope is unwrapped
 * with the provider it names, checked against its ciphertext, wrapped again
 * and stored with one compare and set update of the wrapped key and its key
 * reference. Ciphertext, nonce and tag are never written. A crash leaves each
 * envelope old or new, and a rerun continues with what is left.
 */
export async function keysMigrate(
  ops: OpsContext,
  options: MigrationOptions,
): Promise<MigrationReport> {
  const source = options.to === KEK_PROVIDER_ID ? LOCAL_PROVIDER_ID : KEK_PROVIDER_ID;
  const repos = createRepositories(ops.db);
  const pending = emptyCounts();
  for (const row of await repos.keyMigration.counts()) {
    if (row.kmsProvider === source) pending[row.kind] = row.count;
  }
  const report: MigrationReport = {
    target: options.to,
    pending,
    processed: 0,
    moved: 0,
    skippedConcurrent: 0,
    failed: [],
    interrupted: false,
  };
  if (options.to === LOCAL_PROVIDER_ID) {
    // A key wrapped by a customer's provider cannot be handed to the local keyring behind their back.
    const customers = await repos.workspaceKeyConfigs.onCustomerKeys();
    if (customers.length > 0) {
      throw new OpsError(
        `${String(customers.length)} workspaces are on a customer managed key. Return each to the platform key through an approved key change before moving back to the local keyring. Nothing was changed.`,
      );
    }
  }
  const total = Object.values(pending).reduce((sum, n) => sum + n, 0);
  // Both providers are checked even for a dry run, so it says whether a real run could start.
  const keys = await migrationKeys(ops);
  if (options.dryRun || total === 0) {
    keys.close();
    return report;
  }

  const cipher = new SecretCipher(options.to === KEK_PROVIDER_ID ? keys.forward : keys.reverse);
  const keyRows = new Map<string, string>();
  const keyRowFor = async (workspaceId: string, envelope: SecretEnvelope): Promise<string> => {
    const name = `${workspaceId}\u0000${envelope.providerId}\u0000${envelope.keyId}`;
    let id = keyRows.get(name);
    if (id === undefined) {
      const scope = createAuthorizedWorkspaceScope(workspaceId);
      const row =
        (await repos.encryptionKeys.find(scope, envelope.providerId, envelope.keyId)) ??
        (await withTransaction(ops.db, (tx) =>
          createRepositories(tx).encryptionKeys.ensureActive(
            scope,
            envelope.providerId,
            envelope.keyId,
          ),
        ));
      id = row.id;
      keyRows.set(name, id);
    }
    return id;
  };

  await recordEvent(ops, 'encryption.migration_started', 'SUCCESS', {
    target: options.to,
    pending: total,
  });
  const stop = () => options.signal?.aborted === true;
  try {
    kinds: for (const kind of ENVELOPE_KINDS) {
      let after: string | undefined;
      for (;;) {
        if (stop()) {
          report.interrupted = true;
          break kinds;
        }
        const rows = await repos.keyMigration.page(kind, source, options.batchSize, after);
        if (rows.length === 0) break;
        for (const row of rows) {
          after = row.id;
          if (stop()) {
            report.interrupted = true;
            break kinds;
          }
          report.processed += 1;
          try {
            const result =
              kind === 'integration_credential'
                ? await cipher.rewrapCredential(envelopeOf(row), credentialContext(row))
                : await cipher.rewrapSecret(envelopeOf(row), secretContext(row));
            if (result.changed) {
              const stored = await repos.keyMigration.move(row, {
                encryptionKeyId: await keyRowFor(row.workspaceId, result.envelope),
                kmsKeyVersion: result.envelope.keyVersion,
                encryptedDataKey: result.envelope.wrappedKey,
              });
              if (stored) report.moved += 1;
              else report.skippedConcurrent += 1;
            }
          } catch (error) {
            report.failed.push({ kind, id: row.id, code: failureCode(error) });
            if (options.maxFailures !== undefined && report.failed.length >= options.maxFailures) {
              report.interrupted = true;
            }
          } finally {
            options.onItem?.(report);
          }
          if (report.interrupted) break kinds;
        }
      }
    }
  } finally {
    keys.close();
    await recordEvent(
      ops,
      report.interrupted ? 'encryption.migration_interrupted' : 'encryption.migration_completed',
      report.failed.length > 0 ? 'FAILURE' : 'SUCCESS',
      {
        target: options.to,
        processed: report.processed,
        moved: report.moved,
        skippedConcurrent: report.skippedConcurrent,
        failed: report.failed.length,
        failedIds: report.failed.slice(0, MAX_LISTED_FAILURES).map((f) => f.id),
      },
    );
  }
  return report;
}

export function printMigration(ops: OpsContext, report: MigrationReport, dryRun: boolean): number {
  const { io } = ops;
  const where = report.target === KEK_PROVIDER_ID ? 'workspace keys' : 'the local keyring';
  const total = Object.values(report.pending).reduce((sum, n) => sum + n, 0);
  io.out(`${String(total)} envelopes to move to ${where}:`);
  for (const kind of ENVELOPE_KINDS) {
    io.out(`  ${kind.padEnd(24)} ${String(report.pending[kind]).padStart(8)}`);
  }
  if (dryRun) {
    io.out('Dry run: nothing was changed.');
    return 0;
  }
  io.out(
    `Processed ${String(report.processed)}: ${String(report.moved)} moved, ${String(report.skippedConcurrent)} changed by someone else meanwhile, ${String(report.failed.length)} failed.`,
  );
  for (const failure of report.failed.slice(0, MAX_LISTED_FAILURES)) {
    io.err(`  failed ${failure.kind} ${failure.id}: ${failure.code}`);
  }
  if (report.interrupted) io.err('Stopped before the end. Run the command again to continue.');
  return report.failed.length > 0 || report.interrupted ? 1 : 0;
}

/**
 * Which provider wraps how many envelopes of each kind. Exit code 3 while
 * envelopes sit on both, which is the state between the start of a migration
 * and its end.
 */
export async function keysMigrationStatus(ops: OpsContext): Promise<number> {
  const repos = createRepositories(ops.db);
  const counts = await repos.keyMigration.counts();
  const providers = [...new Set(counts.map((c) => c.kmsProvider))].sort();
  const { io } = ops;
  io.out(`Key provider: ${ops.env.ENCRYPTION_PROVIDER}`);
  io.out(
    ops.env.ENCRYPTION_LEGACY_KEYRING_FILE
      ? 'Old keyring: still named (before cut over)'
      : 'Old keyring: not named',
  );
  if (counts.length === 0) io.out('No stored envelopes.');
  for (const provider of providers) {
    const of = (kind: EnvelopeKind) =>
      counts.find((c) => c.kmsProvider === provider && c.kind === kind)?.count ?? 0;
    io.out(
      `  ${provider.padEnd(8)} ${ENVELOPE_KINDS.map((kind) => `${kind} ${String(of(kind))}`).join(', ')}`,
    );
  }
  const workspaceKeys = await ops.db.encryptionKey.groupBy({
    by: ['rootProvider'],
    where: { kmsProvider: KEK_PROVIDER_ID },
    _count: true,
  });
  for (const row of workspaceKeys) {
    io.out(`  ${String(row._count)} workspace key versions wrapped by ${row.rootProvider ?? '?'}`);
  }
  const onLocal = counts.some((c) => c.kmsProvider === LOCAL_PROVIDER_ID);
  const onKek = counts.some((c) => c.kmsProvider === KEK_PROVIDER_ID);
  if (onLocal && onKek) {
    io.out('Envelopes sit on both providers: a migration is in progress or was interrupted.');
    return 3;
  }
  return 0;
}

export interface MigrationVerifyReport {
  checked: number;
  failed: { kind: EnvelopeKind; id: string; code: string }[];
}

/** Authenticates every stored envelope of every kind through the provider it names. */
export async function verifyAllEnvelopes(
  ops: OpsContext,
  options: { limit?: number | undefined; batchSize: number },
): Promise<MigrationVerifyReport> {
  const runtime = await loadEncryption(ops.env);
  if (runtime.status !== 'ready' || !runtime.workspaceKeys) {
    throw new OpsError('This command needs ENCRYPTION_PROVIDER=openbao');
  }
  runtime.workspaceKeys.attach(ops.db);
  const cipher = new SecretCipher(runtime.provider);
  const repos = createRepositories(ops.db);
  const report: MigrationVerifyReport = { checked: 0, failed: [] };
  const providers = [KEK_PROVIDER_ID, LOCAL_PROVIDER_ID];
  const full = () => options.limit !== undefined && report.checked >= options.limit;
  try {
    for (const kind of ENVELOPE_KINDS) {
      for (const provider of providers) {
        let after: string | undefined;
        while (!full()) {
          const rows = await repos.keyMigration.page(kind, provider, options.batchSize, after);
          if (rows.length === 0) break;
          for (const row of rows) {
            after = row.id;
            if (full()) break;
            report.checked += 1;
            try {
              if (kind === 'integration_credential') {
                await cipher.verifyCredential(envelopeOf(row), credentialContext(row));
              } else {
                await cipher.verifySecret(envelopeOf(row), secretContext(row));
              }
            } catch (error) {
              report.failed.push({ kind, id: row.id, code: failureCode(error) });
            }
          }
        }
      }
    }
  } finally {
    runtime.workspaceKeys.cache.destroy();
  }
  return report;
}
