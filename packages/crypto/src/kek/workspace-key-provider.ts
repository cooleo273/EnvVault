import { randomBytes, randomUUID } from 'node:crypto';
import { AAD_DOMAINS, encodeAad } from '../aad.js';
import { GCM_NONCE_BYTES, GCM_TAG_BYTES, open, seal } from '../aes-gcm.js';
import { DATA_KEY_BYTES, DataKey } from '../data-key.js';
import {
  type CryptoError,
  CryptoInputError,
  DecryptionError,
  KeyAccessDeniedError,
  KeyConfigurationError,
  KeyNotFoundError,
  KeyProviderUnavailableError,
} from '../errors.js';
import type {
  DataKeyContext,
  GeneratedDataKey,
  KeyConfigurationReport,
  KeyManagementProvider,
  KeyMetadata,
  KeyReference,
  WrappedDataKey,
} from '../provider.js';
import { assertServerRuntime } from '../runtime.js';
import { workspaceKekContext, type WorkspaceKekReference } from './context.js';

export const KEK_PROVIDER_ID = 'kek';
/** Format byte of a data key wrapped by a workspace KEK: version || nonce || key || tag. */
export const KEK_WRAP_FORMAT_VERSION = 1;
const WRAPPED_BYTES = 1 + GCM_NONCE_BYTES + DATA_KEY_BYTES + GCM_TAG_BYTES;

export const KEK_CACHE_TTL_DEFAULT_MS = 300_000;
const KEK_CACHE_TTL_MIN_MS = 30_000;
const KEK_CACHE_TTL_MAX_MS = 900_000;
const FAILURE_TTL_MS = 10_000;

/** A workspace KEK as it is stored: wrapped by the workspace's root provider, never in clear. */
export interface StoredWorkspaceKek extends WorkspaceKekReference {
  readonly wrapping: WrappedDataKey;
}

export interface WorkspaceKekStore {
  /** The key that wraps new data keys for this workspace, or null before the first one. */
  active(workspaceId: string): Promise<StoredWorkspaceKek | null>;
  /** One version of one workspace's key. Null when that workspace has no such key. */
  find(reference: WorkspaceKekReference): Promise<StoredWorkspaceKek | null>;
  /**
   * Makes `kek` the active key of its workspace, provided the active version
   * is still `replaces` (null: there is none yet). Returns the key that is
   * active afterwards, which is another one when a concurrent caller won.
   */
  activate(kek: StoredWorkspaceKek, replaces: number | null): Promise<StoredWorkspaceKek>;
}

export interface WorkspaceKeyProviderOptions {
  readonly store: WorkspaceKekStore;
  /** The root provider that holds this workspace's key: the platform's, or the customer's. */
  readonly root: (workspaceId: string) => Promise<KeyManagementProvider>;
  /** How long an unwrapped KEK stays in memory. Also the delay of a revocation. */
  readonly cacheTtlMs?: number;
  readonly maxCachedKeys?: number;
  readonly now?: () => number;
}

interface Cached {
  readonly key: DataKey;
  readonly workspaceId: string;
  readonly expires: number;
}

const id = (reference: WorkspaceKekReference) =>
  `${reference.keyId}:${String(reference.keyVersion)}`;

function workspaceOf(context: DataKeyContext): string {
  if (context.purpose === 'workspace-kek') {
    throw new CryptoInputError('A workspace key cannot wrap another workspace key');
  }
  const field = context.fields.find(([name]) => name === 'workspaceId');
  if (!field) throw new CryptoInputError('Encryption context has no workspace');
  return field[1];
}

function wrapAad(reference: WorkspaceKekReference, context: DataKeyContext): Buffer {
  return encodeAad(AAD_DOMAINS.dataKeyWrap, [
    ['provider', KEK_PROVIDER_ID],
    ['keyId', reference.keyId],
    ['keyVersion', String(reference.keyVersion)],
    ['purpose', context.purpose],
    ...context.fields,
  ]);
}

/**
 * The provider business code uses. Each workspace has its own key encryption
 * key; data keys are wrapped with it here, in memory, and the root provider
 * is asked only to wrap or unwrap that KEK.
 *
 * Unwrapped KEKs are cached for a short time, in this process only. While an
 * entry is alive the root provider is not consulted, so a revocation takes
 * effect when the entry expires. Nothing is cached after a failure except the
 * failure itself, briefly, so a dead provider is not called in a loop.
 */
export class WorkspaceKeyProvider implements KeyManagementProvider {
  readonly providerId = KEK_PROVIDER_ID;
  readonly #options: WorkspaceKeyProviderOptions;
  readonly #ttl: number;
  readonly #max: number;
  readonly #keys = new Map<string, Cached>();
  readonly #active = new Map<string, { reference: WorkspaceKekReference; expires: number }>();
  readonly #failures = new Map<string, { error: CryptoError; until: number }>();
  readonly #loading = new Map<string, Promise<DataKey>>();
  readonly #creating = new Map<string, Promise<WorkspaceKekReference>>();

  constructor(options: WorkspaceKeyProviderOptions) {
    assertServerRuntime();
    const ttl = options.cacheTtlMs ?? KEK_CACHE_TTL_DEFAULT_MS;
    if (!Number.isFinite(ttl) || ttl < KEK_CACHE_TTL_MIN_MS || ttl > KEK_CACHE_TTL_MAX_MS) {
      throw new KeyConfigurationError('The workspace key cache period is out of range');
    }
    this.#options = options;
    this.#ttl = ttl;
    this.#max = options.maxCachedKeys ?? 1_000;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  /** Forgets cached keys, of one workspace or of all. Each is zeroed. */
  flush(workspaceId?: string): void {
    for (const [key, entry] of this.#keys) {
      if (workspaceId !== undefined && entry.workspaceId !== workspaceId) continue;
      entry.key.destroy();
      this.#keys.delete(key);
    }
    if (workspaceId === undefined) {
      this.#active.clear();
      this.#failures.clear();
    } else {
      this.#active.delete(workspaceId);
      for (const key of this.#failures.keys()) {
        if (key.startsWith(`${workspaceId}/`)) this.#failures.delete(key);
      }
    }
  }

  #remember(reference: WorkspaceKekReference, key: DataKey): void {
    const now = this.#now();
    for (const [name, entry] of this.#keys) {
      if (entry.expires > now && this.#keys.size < this.#max) break;
      entry.key.destroy();
      this.#keys.delete(name);
    }
    this.#keys.set(id(reference), {
      key,
      workspaceId: reference.workspaceId,
      expires: now + this.#ttl,
    });
  }

  #fail(scope: string, error: unknown): never {
    if (error instanceof KeyProviderUnavailableError || error instanceof KeyAccessDeniedError) {
      this.#failures.set(scope, { error, until: this.#now() + FAILURE_TTL_MS });
    }
    throw error;
  }

  #recentFailure(scope: string): void {
    const failure = this.#failures.get(scope);
    if (!failure) return;
    if (failure.until > this.#now()) throw failure.error;
    this.#failures.delete(scope);
  }

  async #key(reference: WorkspaceKekReference): Promise<DataKey> {
    const name = id(reference);
    const cached = this.#keys.get(name);
    if (cached?.workspaceId === reference.workspaceId) {
      if (cached.expires > this.#now() && !cached.key.destroyed) return cached.key;
      cached.key.destroy();
      this.#keys.delete(name);
    }
    const scope = `${reference.workspaceId}/${name}`;
    this.#recentFailure(scope);
    let loading = this.#loading.get(scope);
    if (!loading) {
      loading = this.#load(reference)
        .catch((error: unknown) => this.#fail(scope, error))
        .finally(() => {
          this.#loading.delete(scope);
        });
      this.#loading.set(scope, loading);
    }
    return loading;
  }

  async #load(reference: WorkspaceKekReference): Promise<DataKey> {
    let context: DataKeyContext;
    try {
      context = workspaceKekContext(reference);
    } catch {
      throw new KeyNotFoundError();
    }
    const stored = await this.#options.store.find(reference);
    if (!stored) throw new KeyNotFoundError();
    const root = await this.#options.root(reference.workspaceId);
    if (stored.wrapping.providerId !== root.providerId) throw new KeyNotFoundError();
    const key = await root.unwrapDataKey(stored.wrapping, context);
    this.#remember(reference, key);
    return key;
  }

  async #activeReference(workspaceId: string): Promise<WorkspaceKekReference> {
    const cached = this.#active.get(workspaceId);
    if (cached && cached.expires > this.#now()) return cached.reference;
    const stored = await this.#options.store.active(workspaceId);
    const reference = stored
      ? { workspaceId, keyId: stored.keyId, keyVersion: stored.keyVersion }
      : await this.#createOnce(workspaceId, null);
    this.#active.set(workspaceId, { reference, expires: this.#now() + this.#ttl });
    return reference;
  }

  #createOnce(workspaceId: string, replaces: number | null): Promise<WorkspaceKekReference> {
    let creating = this.#creating.get(workspaceId);
    if (!creating) {
      const scope = `${workspaceId}/new`;
      this.#recentFailure(scope);
      creating = this.#create(workspaceId, replaces)
        .catch((error: unknown) => this.#fail(scope, error))
        .finally(() => {
          this.#creating.delete(workspaceId);
        });
      this.#creating.set(workspaceId, creating);
    }
    return creating;
  }

  async #create(workspaceId: string, replaces: number | null): Promise<WorkspaceKekReference> {
    const reference = { workspaceId, keyId: randomUUID(), keyVersion: (replaces ?? 0) + 1 };
    const root = await this.#options.root(workspaceId);
    const { dataKey, wrapped } = await root.generateDataKey(workspaceKekContext(reference));
    let stored: StoredWorkspaceKek;
    try {
      stored = await this.#options.store.activate({ ...reference, wrapping: wrapped }, replaces);
    } catch (error) {
      dataKey.destroy();
      throw error;
    }
    if (stored.keyId !== reference.keyId) {
      // Another instance created the key first; theirs is the one that was stored.
      dataKey.destroy();
      return { workspaceId, keyId: stored.keyId, keyVersion: stored.keyVersion };
    }
    this.#remember(reference, dataKey);
    return reference;
  }

  /**
   * Gives a workspace a new active KEK version. Older versions keep unwrapping
   * what they wrapped until their data keys are rewrapped.
   */
  async rotateWorkspaceKey(workspaceId: string): Promise<KeyReference> {
    const current = await this.#options.store.active(workspaceId);
    this.#active.delete(workspaceId);
    const reference = await this.#createOnce(workspaceId, current?.keyVersion ?? null);
    return { keyId: reference.keyId, keyVersion: reference.keyVersion };
  }

  /** Runs `use` with the key, loading it again if it was evicted in between. */
  async #withKey<T>(reference: WorkspaceKekReference, use: (kek: Buffer) => T): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const key = await this.#key(reference);
      if (!key.destroyed) return key.use(use);
      if (attempt > 0) throw new KeyProviderUnavailableError();
    }
  }

  async #wrap(dataKey: DataKey, context: DataKeyContext): Promise<WrappedDataKey> {
    const reference = await this.#activeReference(workspaceOf(context));
    const aad = wrapAad(reference, context);
    const sealed = await this.#withKey(reference, (kek) =>
      dataKey.use((material) => seal(kek, material, aad)),
    );
    return {
      providerId: this.providerId,
      keyId: reference.keyId,
      keyVersion: reference.keyVersion,
      wrappedKey: Buffer.concat([
        Buffer.from([KEK_WRAP_FORMAT_VERSION]),
        sealed.nonce,
        sealed.ciphertext,
        sealed.tag,
      ]),
    };
  }

  async generateDataKey(context: DataKeyContext): Promise<GeneratedDataKey> {
    workspaceOf(context);
    const dataKey = DataKey.fromBytes(randomBytes(DATA_KEY_BYTES));
    try {
      return { dataKey, wrapped: await this.#wrap(dataKey, context) };
    } catch (error) {
      dataKey.destroy();
      throw error;
    }
  }

  wrapDataKey(dataKey: DataKey, context: DataKeyContext): Promise<WrappedDataKey> {
    return this.#wrap(dataKey, context);
  }

  async unwrapDataKey(wrapped: WrappedDataKey, context: DataKeyContext): Promise<DataKey> {
    if (wrapped.providerId !== this.providerId) throw new KeyNotFoundError();
    const workspaceId = workspaceOf(context);
    const blob = wrapped.wrappedKey;
    if (
      !Buffer.isBuffer(blob) ||
      blob.length !== WRAPPED_BYTES ||
      blob[0] !== KEK_WRAP_FORMAT_VERSION
    ) {
      throw new DecryptionError();
    }
    const reference = { workspaceId, keyId: wrapped.keyId, keyVersion: wrapped.keyVersion };
    const nonceEnd = 1 + GCM_NONCE_BYTES;
    const keyEnd = nonceEnd + DATA_KEY_BYTES;
    const aad = wrapAad(reference, context);
    const material = await this.#withKey(reference, (kek) =>
      open(
        kek,
        {
          nonce: blob.subarray(1, nonceEnd),
          ciphertext: blob.subarray(nonceEnd, keyEnd),
          tag: blob.subarray(keyEnd),
        },
        aad,
      ),
    );
    return DataKey.fromBytes(material);
  }

  async getActiveKeyVersion(context?: DataKeyContext): Promise<KeyReference> {
    if (!context) throw new CryptoInputError('A workspace is needed to name its active key');
    const reference = await this.#activeReference(workspaceOf(context));
    return { keyId: reference.keyId, keyVersion: reference.keyVersion };
  }

  /** Workspace keys are listed from their store, not from here. */
  listKeyMetadata(): Promise<readonly KeyMetadata[]> {
    return Promise.resolve([]);
  }

  /** There is no single key to check; each root provider validates its own. */
  validateKeyConfiguration(): Promise<KeyConfigurationReport> {
    return Promise.reject(
      new KeyConfigurationError('Validate the root key provider of a workspace instead'),
    );
  }

  /** There is no process wide key here; see {@link rotateWorkspaceKey}. */
  rotateWrappingKey(): Promise<KeyReference> {
    return Promise.reject(new KeyConfigurationError('Rotate the key of one workspace instead'));
  }

  /** Zeroes every cached key. */
  destroy(): void {
    this.flush();
  }
}
