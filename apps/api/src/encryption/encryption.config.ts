import { readFile } from 'node:fs/promises';
import {
  AppRoleTokenSource,
  isCryptoError,
  KeyAccessDeniedError,
  type KeyManagementProvider,
  KeyProviderUnavailableError,
  loadLocalKeyProvider,
  MigratingKeyProvider,
  OpenBaoTransitProvider,
  WorkspaceKeyProvider,
} from '@envvault/crypto';
import type { PrismaClient } from '@envvault/database';
import type { Env } from '../config/env.js';
import { DatabaseWorkspaceKeyStore } from './workspace-key.store.js';

/** Encryption state resolved before the Nest application is created. */
export type EncryptionRuntime =
  | { readonly status: 'disabled' }
  | {
      readonly status: 'ready';
      /** What business code encrypts and decrypts with. */
      readonly provider: KeyManagementProvider;
      /**
       * Present when workspace keys sit between the provider that holds the
       * root key and the data keys.
       */
      readonly workspaceKeys?: {
        /** The provider that holds the platform's root key. Health asks this one. */
        readonly root: KeyManagementProvider;
        readonly cache: WorkspaceKeyProvider;
        /** Gives the key store the application's database client. */
        attach(db: PrismaClient): void;
        /**
         * Says which provider holds the root of each workspace's key. Until
         * this is called every workspace is on the platform's.
         */
        useRoots(resolve: (workspaceId: string) => Promise<KeyManagementProvider>): void;
        /** Why the root provider did not pass its check at start, when it did not. */
        readonly startupProblem: 'KEY_PROVIDER_UNAVAILABLE' | 'KEY_ACCESS_DENIED' | null;
      };
    };

export const DISABLED_ENCRYPTION: EncryptionRuntime = Object.freeze({ status: 'disabled' });

/**
 * Raised when encryption is configured but unusable (missing or malformed
 * keyring, wrong permissions, forbidden environment). Distinct from
 * EnvValidationError and from general start-up failures. The message names
 * the problem only, never key material or file contents.
 */
export class EncryptionConfigurationError extends Error {
  constructor(reason: string) {
    super(`Invalid encryption configuration: ${reason}`);
    this.name = 'EncryptionConfigurationError';
  }
}

async function loadOpenBao(env: Env): Promise<EncryptionRuntime> {
  const address = new URL(env.OPENBAO_ADDR ?? '').origin;
  const secretIdFile = env.OPENBAO_SECRET_ID_FILE ?? '';
  const tokens = new AppRoleTokenSource({
    address,
    mount: env.OPENBAO_APPROLE_MOUNT,
    roleId: env.OPENBAO_ROLE_ID ?? '',
    // Read at every sign in, so a rotated secret id needs no restart.
    secretId: async () => (await readFile(secretIdFile, 'utf8')).trim(),
    ...(env.OPENBAO_NAMESPACE ? { namespace: env.OPENBAO_NAMESPACE } : {}),
  });
  const root = new OpenBaoTransitProvider({
    address,
    mount: env.OPENBAO_TRANSIT_MOUNT,
    keyName: env.OPENBAO_TRANSIT_KEY ?? '',
    token: tokens.token,
    onTokenRefused: () => tokens.forget(),
    ...(env.OPENBAO_NAMESPACE ? { namespace: env.OPENBAO_NAMESPACE } : {}),
  });
  const store = new DatabaseWorkspaceKeyStore();
  let rootOf = (_workspaceId: string): Promise<KeyManagementProvider> => Promise.resolve(root);
  const cache = new WorkspaceKeyProvider({
    store,
    root: (workspaceId) => rootOf(workspaceId),
    cacheTtlMs: env.ENCRYPTION_KEK_CACHE_TTL_SECONDS * 1_000,
  });
  const legacy =
    env.ENCRYPTION_LEGACY_KEYRING_FILE === undefined
      ? null
      : await loadLocalKeyProvider({ file: env.ENCRYPTION_LEGACY_KEYRING_FILE }, env.NODE_ENV, {});

  // A provider that is down or sealed at start does not stop the API: sign in,
  // metadata and audit need no key, and reads fail closed until it returns.
  // Anything else wrong with the configuration does stop it.
  let startupProblem: 'KEY_PROVIDER_UNAVAILABLE' | 'KEY_ACCESS_DENIED' | null = null;
  try {
    await root.validateKeyConfiguration();
  } catch (error) {
    if (error instanceof KeyProviderUnavailableError) startupProblem = 'KEY_PROVIDER_UNAVAILABLE';
    else if (error instanceof KeyAccessDeniedError) startupProblem = 'KEY_ACCESS_DENIED';
    else throw error;
  }
  return {
    status: 'ready',
    provider: legacy ? new MigratingKeyProvider(cache, [legacy]) : cache,
    workspaceKeys: {
      root,
      cache,
      attach: (db) => {
        store.attach(db);
      },
      useRoots: (resolve) => {
        rootOf = resolve;
      },
      startupProblem,
    },
  };
}

/**
 * Loads and self-tests the configured key provider. Never generates keys:
 * without explicit configuration encryption stays disabled.
 */
export async function loadEncryption(env: Env): Promise<EncryptionRuntime> {
  if (env.ENCRYPTION_PROVIDER === 'none') return DISABLED_ENCRYPTION;
  try {
    if (env.ENCRYPTION_PROVIDER === 'openbao') return await loadOpenBao(env);
    const provider = await loadLocalKeyProvider(
      env.ENCRYPTION_KEYRING_FILE !== undefined
        ? { file: env.ENCRYPTION_KEYRING_FILE }
        : { inline: env.ENCRYPTION_LOCAL_KEYRING ?? '' },
      env.NODE_ENV,
      { acceptSelfManagedProduction: env.ENCRYPTION_SELF_MANAGED_ACKNOWLEDGED },
    );
    return { status: 'ready', provider };
  } catch (error) {
    throw new EncryptionConfigurationError(
      isCryptoError(error) ? error.message : 'the key provider could not be initialised',
    );
  }
}
