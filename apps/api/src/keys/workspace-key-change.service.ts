import { timingSafeEqual, X509Certificate } from 'node:crypto';
import { HttpStatus, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  isCryptoError,
  KEK_PROVIDER_ID,
  type KeyManagementProvider,
  SecretCipher,
  type SecretEnvelope,
  workspaceKekContext,
  type WrappedDataKey,
} from '@envvault/crypto';
import {
  createRepositories,
  ENVELOPE_KINDS,
  type MigratableEnvelope,
  type Repositories,
  withTransaction,
  type WorkspaceChangeRequestRecord,
  type WorkspaceKeyRecord,
} from '@envvault/database';
import {
  COLLABORATION_ERROR_CODES,
  ENCRYPTION_ERROR_CODES,
  type KeyProviderCheck,
  vaultTransitSettingsSchema,
  type WorkspaceKeyProvider as ProviderKind,
} from '@envvault/shared';
import { ApiException } from '../common/api-exception.js';
import { uuidV7 } from '../common/uuid-v7.js';
import { ChangeRequestsService } from '../collaboration/change-requests.service.js';
import type {
  PublicKeySettings,
  WorkspaceKeyChangeHandler,
} from '../collaboration/workspace-requests.js';
import { DatabaseService } from '../database/database.service.js';
import {
  type StoredTransitSettings,
  type TransitCredential,
  WorkspaceRootsService,
} from './workspace-roots.service.js';

/** Days the wrappings under the previous provider are kept after a move. */
export const PREVIOUS_WRAPPING_DAYS = 7;
const REWRAP_BATCH = 200;
const DAY_MS = 86_400_000;

interface Prepared {
  provider: ProviderKind;
  settings: PublicKeySettings;
  credentialId: string | null;
  moved: { key: WorkspaceKeyRecord; next: WrappedDataKey }[];
}

const unavailable = () =>
  new ApiException(
    HttpStatus.CONFLICT,
    COLLABORATION_ERROR_CODES.KEY_CHANGE_NOT_AVAILABLE,
    'This key provider is not available for this workspace.',
  );

/** What went wrong with a provider, as a category a person can act on. */
function checkOf(error: unknown): KeyProviderCheck {
  const code = isCryptoError(error) ? error.code : 'UNKNOWN';
  if (code === 'KEY_ACCESS_DENIED') {
    return {
      ok: false,
      reason: 'ACCESS_DENIED',
      message:
        'The key provider answered and refused. Check the credential and that its policy allows encrypt and decrypt on this key.',
    };
  }
  if (code === 'KEY_PROVIDER_UNAVAILABLE') {
    return {
      ok: false,
      reason: 'UNREACHABLE',
      message:
        'The key provider did not answer. Check the address, that it is unsealed, and its certificate authority.',
    };
  }
  return {
    ok: false,
    reason: 'SETTINGS',
    message:
      'These settings cannot be used. Check the address, the mount and key name, and that the key is a derived Transit key.',
  };
}

/**
 * Carries out an approved change of the key that protects a workspace:
 * to a customer's own Transit key, or back to the platform's.
 *
 * A workspace key is never replaced by moving it. Its existing versions are
 * wrapped a second time under the new provider and verified; the old wrapping
 * is kept for a while. Then a new version is created under the new provider
 * and the data keys are rewrapped onto it, so the previous provider no longer
 * protects anything current. No value is encrypted again at any point.
 */
@Injectable()
export class WorkspaceKeyChangeService implements WorkspaceKeyChangeHandler, OnModuleInit {
  private readonly logger = new Logger(WorkspaceKeyChangeService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly roots: WorkspaceRootsService,
    private readonly requests: ChangeRequestsService,
  ) {}

  onModuleInit(): void {
    // Without workspace keys there is nothing to move, and the default refusal stays.
    if (this.roots.workspaceKeys) this.requests.workspaceRequests.useHandler(this);
  }

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  /* ------------------------------------------------------------ settings */

  private parse(settings: Record<string, unknown>): {
    stored: StoredTransitSettings;
    credential: TransitCredential;
  } {
    const parsed = vaultTransitSettingsSchema.safeParse(settings);
    if (!parsed.success) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'BAD_REQUEST',
        'Check the key provider settings',
        {},
        parsed.error.issues.map((issue) => ({
          path: `settings.${issue.path.join('.')}`,
          message: issue.message,
        })),
      );
    }
    const { secretId, token, caCertificate, ...rest } = parsed.data;
    if (caCertificate !== undefined) {
      try {
        // Parsed here so a malformed certificate is a settings error, not a failed connection.
        if (!new X509Certificate(caCertificate).ca) throw new Error('not a CA');
      } catch {
        throw new ApiException(
          HttpStatus.BAD_REQUEST,
          'BAD_REQUEST',
          'Check the key provider settings',
          {},
          [
            {
              path: 'settings.caCertificate',
              message: 'This is not a certificate authority certificate',
            },
          ],
        );
      }
    }
    return {
      stored: {
        address: rest.address,
        mount: rest.mount,
        keyName: rest.keyName,
        namespace: rest.namespace ?? null,
        approleMount: rest.approleMount,
        caCertificate: caCertificate ?? null,
        auth: token === undefined ? 'approle' : 'token',
        roleId: rest.roleId ?? null,
      },
      credential: token === undefined ? { secretId: secretId ?? '' } : { token },
    };
  }

  private static readable(stored: StoredTransitSettings): PublicKeySettings {
    // The certificate itself is not secret, but it is long; whether one is set is what matters here.
    const { caCertificate, ...rest } = stored;
    return { ...rest, hasCaCertificate: caCertificate !== null };
  }

  /** Tries a customer's provider with a wrap and an unwrap, saving nothing. */
  async check(settings: Record<string, unknown>): Promise<KeyProviderCheck> {
    if (!this.roots.customerKeysEnabled) throw unavailable();
    const { stored, credential } = this.parse(settings);
    try {
      await this.roots.customerProvider(stored, credential).validateKeyConfiguration();
      return {
        ok: true,
        reason: null,
        message: 'The key provider wrapped and unwrapped a test key.',
      };
    } catch (error) {
      return checkOf(error);
    }
  }

  /* -------------------------------------------------------------- handler */

  async propose(input: {
    workspaceId: string;
    requestId: string;
    provider: ProviderKind;
    settings: Record<string, unknown>;
  }): Promise<PublicKeySettings> {
    if (!this.roots.workspaceKeys) throw unavailable();
    const current = await this.repos.workspaceKeyConfigs.get(input.workspaceId);
    if (input.provider === 'PLATFORM') {
      // Returning to the platform key only makes sense from somewhere else.
      if (current?.provider !== 'VAULT_TRANSIT') throw unavailable();
      return {};
    }
    if (!this.roots.customerKeysEnabled) throw unavailable();
    const { stored, credential } = this.parse(input.settings);
    try {
      await this.roots.customerProvider(stored, credential).validateKeyConfiguration();
    } catch (error) {
      throw new ApiException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ENCRYPTION_ERROR_CODES.KEY_PROVIDER_CHECK_FAILED,
        checkOf(error).message,
      );
    }
    // Sealed under the platform root, bound to this workspace and to its own id.
    await this.repos.workspaceKeyConfigs.addCredential(
      await this.roots.sealCredential(input.workspaceId, uuidV7(), input.requestId, credential),
    );
    // The certificate is kept with the settings: it is what the connection will trust.
    return { ...WorkspaceKeyChangeService.readable(stored), caCertificate: stored.caCertificate };
  }

  private async target(record: WorkspaceChangeRequestRecord): Promise<{
    provider: ProviderKind;
    settings: PublicKeySettings;
    credentialId: string | null;
    root: KeyManagementProvider;
  }> {
    const keys = this.roots.workspaceKeys;
    if (!keys) throw unavailable();
    const payload = record.payload as { provider?: string; settings?: PublicKeySettings };
    if (payload.provider !== 'VAULT_TRANSIT') {
      return { provider: 'PLATFORM', settings: {}, credentialId: null, root: keys.root };
    }
    if (!this.roots.customerKeysEnabled) throw unavailable();
    const stored = await this.repos.workspaceKeyConfigs.credentialOfRequest(
      record.workspaceId,
      record.id,
    );
    if (!stored) throw unavailable();
    const settings = payload.settings ?? {};
    return {
      provider: 'VAULT_TRANSIT',
      settings,
      credentialId: stored.id,
      root: this.roots.customerProvider(
        settings as unknown as StoredTransitSettings,
        await this.roots.openCredential(stored),
      ),
    };
  }

  /**
   * Wraps every version of the workspace key under the new provider and
   * proves each new wrapping opens to the same key. Nothing is stored here.
   */
  async prepare(record: WorkspaceChangeRequestRecord): Promise<Prepared> {
    const target = await this.target(record);
    const from = await this.roots.rootFor(record.workspaceId);
    const moved: Prepared['moved'] = [];
    for (const key of await this.repos.workspaceKeys.versions(record.workspaceId)) {
      const context = workspaceKekContext({
        workspaceId: key.workspaceId,
        keyId: key.keyId,
        keyVersion: key.keyVersion,
      });
      const kek = await from.unwrapDataKey(
        {
          providerId: key.rootProvider,
          keyId: key.rootKeyRef,
          keyVersion: key.rootKeyVersion,
          wrappedKey: Buffer.from(key.wrappedKey),
        },
        context,
      );
      try {
        const next = await target.root.wrapDataKey(kek, context);
        const again = await target.root.unwrapDataKey(next, context);
        const same = again.use((a) =>
          kek.use((b) => a.length === b.length && timingSafeEqual(a, b)),
        );
        again.destroy();
        if (!same) throw new Error('The new wrapping does not open to the same key');
        moved.push({ key, next });
      } finally {
        kek.destroy();
      }
    }
    return {
      provider: target.provider,
      settings: target.settings,
      credentialId: target.credentialId,
      moved,
    };
  }

  async commit(
    repos: Repositories,
    record: WorkspaceChangeRequestRecord,
    prepared: unknown,
  ): Promise<void> {
    const change = prepared as Prepared;
    const now = new Date();
    for (const { key, next } of change.moved) {
      const stored = await repos.workspaceKeys.moveWrapping(
        key,
        {
          wrappedKey: next.wrappedKey,
          rootProvider: next.providerId,
          rootKeyRef: next.keyId,
          rootKeyVersion: next.keyVersion,
        },
        now,
      );
      // Someone else changed the key since it was read: nothing of this change is kept.
      if (!stored) throw new Error('A workspace key changed while it was being moved');
    }
    await repos.workspaceKeyConfigs.put({
      workspaceId: record.workspaceId,
      provider: change.provider,
      settings: change.settings,
      credentialId: change.credentialId,
      changeRequestId: record.id,
      previousWrappingExpiresAt:
        change.moved.length > 0 ? new Date(now.getTime() + PREVIOUS_WRAPPING_DAYS * DAY_MS) : null,
      now,
    });
    // The credential of a provider the workspace no longer uses is not kept.
    await repos.workspaceKeyConfigs.deleteUnusedCredentials(record.workspaceId);
  }

  /** After the change is durable: read through the new provider from now on. */
  async applied(record: WorkspaceChangeRequestRecord): Promise<void> {
    this.roots.forget(record.workspaceId);
    const keys = this.roots.workspaceKeys;
    if (!keys) return;
    if ((await this.repos.workspaceKeys.versions(record.workspaceId)).length === 0) return;
    // A version the previous provider never wrapped. Data keys move onto it in `maintain`.
    await keys.cache.rotateWorkspaceKey(record.workspaceId);
    await this.repos.audit.appendSystem({
      workspaceId: record.workspaceId,
      action: 'encryption.kek_rotated',
      outcome: 'SUCCESS',
      resourceType: 'change_request',
      resourceId: record.id,
      metadata: { reason: 'key_change' },
    });
  }

  async discard(record: { id: string; workspaceId: string }): Promise<void> {
    await this.repos.workspaceKeyConfigs.deleteUnusedCredentials(record.workspaceId, record.id);
  }

  /* ----------------------------------------------------------- follow up */

  private envelope(row: MigratableEnvelope): SecretEnvelope {
    return {
      formatVersion: row.envelopeVersion,
      algorithm: 'AES-256-GCM',
      providerId: row.kmsProvider,
      keyId: row.kmsKeyRef,
      keyVersion: row.kmsKeyVersion ?? 0,
      wrappedKey: row.encryptedDataKey,
      nonce: row.iv,
      ciphertext: row.ciphertext,
      tag: row.authTag,
    };
  }

  /**
   * Moves up to `limit` data keys of a workspace from older versions of its
   * key onto the active one. Returns how many moved and how many are left.
   */
  async rewrap(
    workspaceId: string,
    limit = REWRAP_BATCH,
  ): Promise<{ rewrapped: number; remaining: number }> {
    const keys = this.roots.workspaceKeys;
    const active = await this.repos.workspaceKeys.active(workspaceId);
    if (!keys || !active) return { rewrapped: 0, remaining: 0 };
    const cipher = new SecretCipher(keys.cache);
    const repos = this.repos;
    let rewrapped = 0;
    for (const kind of ENVELOPE_KINDS) {
      if (rewrapped >= limit) break;
      const rows = await repos.keyMigration.page(
        kind,
        KEK_PROVIDER_ID,
        limit - rewrapped,
        undefined,
        {
          workspaceId,
          notEncryptionKeyId: active.keyId,
        },
      );
      for (const row of rows) {
        const ws = row.workspaceId.toLowerCase();
        const result =
          kind === 'integration_credential'
            ? await cipher.rewrapCredential(this.envelope(row), {
                workspaceId: ws,
                connectionId: row.id.toLowerCase(),
              })
            : await cipher.rewrapSecret(this.envelope(row), {
                workspaceId: ws,
                projectId: (row.projectId ?? '').toLowerCase(),
                environmentId: (row.environmentId ?? '').toLowerCase(),
                secretId: (row.secretId ?? '').toLowerCase(),
                secretVersionId: (row.versionId ?? '').toLowerCase(),
              });
        if (!result.changed) continue;
        const stored = await repos.keyMigration.move(row, {
          encryptionKeyId: active.keyId,
          kmsKeyVersion: result.envelope.keyVersion,
          encryptedDataKey: result.envelope.wrappedKey,
        });
        if (stored) rewrapped += 1;
      }
    }
    return {
      rewrapped,
      remaining: await repos.keyMigration.countNotOnKey(workspaceId, KEK_PROVIDER_ID, active.keyId),
    };
  }

  /** A new version of a workspace's key under its current provider, then a first batch of rewraps. */
  async rotate(
    workspaceId: string,
  ): Promise<{ activeKeyVersion: number; rewrapped: number; remaining: number }> {
    const keys = this.roots.workspaceKeys;
    if (!keys) throw unavailable();
    const next = await keys.cache.rotateWorkspaceKey(workspaceId);
    const progress = await this.rewrap(workspaceId);
    return { activeKeyVersion: next.keyVersion, ...progress };
  }

  /**
   * Finishes moves in the background: rewraps a batch for each workspace that
   * moved, and once its grace period is over and nothing is left on an old
   * version, removes the wrappings made under the provider it left.
   */
  async maintain(now: Date): Promise<void> {
    if (!this.roots.workspaceKeys) return;
    const pending = await this.database.client.workspaceKeyConfig.findMany({
      where: { previousWrappingExpiresAt: { not: null } },
      select: { workspaceId: true, previousWrappingExpiresAt: true },
      take: 50,
    });
    for (const { workspaceId, previousWrappingExpiresAt } of pending) {
      try {
        const { remaining } = await this.rewrap(workspaceId);
        if (remaining > 0 || !previousWrappingExpiresAt || previousWrappingExpiresAt > now)
          continue;
        await withTransaction(this.database.client, async (tx) => {
          const inTx = createRepositories(tx);
          const dropped = await inTx.workspaceKeys.dropPreviousWrappings(workspaceId);
          await inTx.workspaceKeyConfigs.clearPreviousWrappingExpiry(workspaceId);
          await inTx.audit.appendSystem({
            workspaceId,
            action: 'encryption.kek_wrapping_removed',
            outcome: 'SUCCESS',
            resourceType: 'workspace',
            metadata: { versions: dropped },
          });
        });
      } catch (error) {
        this.logger.warn(
          `Key change follow up for a workspace did not finish (${isCryptoError(error) ? error.code : 'UNKNOWN'})`,
        );
      }
    }
  }
}
