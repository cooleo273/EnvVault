import { Inject, Injectable } from '@nestjs/common';
import {
  AppRoleTokenSource,
  createSafeFetch,
  type KeyManagementProvider,
  OpenBaoTransitProvider,
  ProviderCredentialCipher,
  type WorkspaceKeyProvider,
} from '@envvault/crypto';
import {
  createRepositories,
  type WorkspaceKeyConfigRecord,
  type WorkspaceKeyCredentialRecord,
} from '@envvault/database';
import { APP_ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { DatabaseService } from '../database/database.service.js';
import type { EncryptionRuntime } from '../encryption/encryption.config.js';
import { ENCRYPTION_RUNTIME } from '../encryption/key-management.service.js';

/** The id stored with what a customer's own Transit key wraps. */
export const CUSTOMER_TRANSIT_PROVIDER_ID = 'vault_transit';
const CONFIG_TTL_MS = 30_000;

/** Settings of a customer's provider as stored: nothing here is a credential. */
export interface StoredTransitSettings {
  address: string;
  mount: string;
  keyName: string;
  namespace: string | null;
  approleMount: string;
  caCertificate: string | null;
  auth: 'approle' | 'token';
  roleId: string | null;
}

/** The credential as it is sealed: one of the two ways to sign in. */
export type TransitCredential = { secretId: string } | { token: string };

/**
 * Says which provider holds the root of each workspace's key: the platform's,
 * or the customer's own. A customer's provider is reached only through the
 * outbound client, with that workspace's CA and nobody else's.
 */
@Injectable()
export class WorkspaceRootsService {
  private readonly configs = new Map<
    string,
    { config: WorkspaceKeyConfigRecord | null; until: number }
  >();
  private readonly customers = new Map<string, KeyManagementProvider>();

  constructor(
    @Inject(APP_ENV) private readonly env: Env,
    @Inject(ENCRYPTION_RUNTIME) private readonly runtime: EncryptionRuntime,
    private readonly database: DatabaseService,
  ) {
    if (runtime.status === 'ready') {
      runtime.workspaceKeys?.useRoots((workspaceId) => this.rootFor(workspaceId));
    }
  }

  /** Present only when workspace keys are in use; customer keys need them. */
  get workspaceKeys(): { root: KeyManagementProvider; cache: WorkspaceKeyProvider } | null {
    return this.runtime.status === 'ready' ? (this.runtime.workspaceKeys ?? null) : null;
  }

  get customerKeysEnabled(): boolean {
    return this.env.BYOK_VAULT_ENABLED && this.workspaceKeys !== null;
  }

  private get repos() {
    return createRepositories(this.database.client);
  }

  /** Forgets what is cached about a workspace, after its configuration changed. */
  forget(workspaceId: string): void {
    this.configs.delete(workspaceId);
    for (const key of this.customers.keys()) {
      if (key.startsWith(`${workspaceId}:`)) this.customers.delete(key);
    }
    this.workspaceKeys?.cache.flush(workspaceId);
  }

  async config(workspaceId: string): Promise<WorkspaceKeyConfigRecord | null> {
    const cached = this.configs.get(workspaceId);
    if (cached && cached.until > Date.now()) return cached.config;
    const config = await this.repos.workspaceKeyConfigs.get(workspaceId);
    this.configs.set(workspaceId, { config, until: Date.now() + CONFIG_TTL_MS });
    return config;
  }

  /** The provider that holds the root of this workspace's key right now. */
  async rootFor(workspaceId: string): Promise<KeyManagementProvider> {
    const keys = this.workspaceKeys;
    if (!keys) throw new Error('Workspace keys are not configured');
    const config = await this.config(workspaceId);
    if (config?.provider !== 'VAULT_TRANSIT' || !config.credentialId) return keys.root;
    const name = `${workspaceId}:${config.credentialId}`;
    let provider = this.customers.get(name);
    if (!provider) {
      const stored = await this.repos.workspaceKeyConfigs.credential(
        workspaceId,
        config.credentialId,
      );
      if (!stored) throw new Error('The credential of a workspace key configuration is missing');
      provider = this.customerProvider(
        config.settings as unknown as StoredTransitSettings,
        await this.openCredential(stored),
      );
      this.customers.set(name, provider);
    }
    return provider;
  }

  private cipher(): ProviderCredentialCipher {
    const keys = this.workspaceKeys;
    if (!keys) throw new Error('Workspace keys are not configured');
    return new ProviderCredentialCipher(keys.root);
  }

  /** Seals a credential under the platform root, bound to its workspace and id. */
  async sealCredential(
    workspaceId: string,
    credentialId: string,
    changeRequestId: string,
    credential: TransitCredential,
  ): Promise<WorkspaceKeyCredentialRecord> {
    const envelope = await this.cipher().seal(JSON.stringify(credential), {
      workspaceId: workspaceId.toLowerCase(),
      credentialId: credentialId.toLowerCase(),
    });
    return {
      id: credentialId,
      workspaceId,
      changeRequestId,
      ciphertext: envelope.ciphertext,
      iv: envelope.nonce,
      authTag: envelope.tag,
      wrappedKey: envelope.wrappedKey,
      rootProvider: envelope.providerId,
      rootKeyRef: envelope.keyId,
      rootKeyVersion: envelope.keyVersion,
    };
  }

  async openCredential(stored: WorkspaceKeyCredentialRecord): Promise<TransitCredential> {
    const text = await this.cipher().open(
      {
        providerId: stored.rootProvider,
        keyId: stored.rootKeyRef,
        keyVersion: stored.rootKeyVersion,
        wrappedKey: Buffer.from(stored.wrappedKey),
        nonce: Buffer.from(stored.iv),
        ciphertext: Buffer.from(stored.ciphertext),
        tag: Buffer.from(stored.authTag),
      },
      { workspaceId: stored.workspaceId.toLowerCase(), credentialId: stored.id.toLowerCase() },
    );
    return JSON.parse(text) as TransitCredential;
  }

  /**
   * A provider for a customer's own Transit key. Every request it makes goes
   * through the outbound client: https only, a checked address, no redirect,
   * and this workspace's CA as the only trust anchor when it gave one.
   */
  customerProvider(
    settings: StoredTransitSettings,
    credential: TransitCredential,
  ): KeyManagementProvider {
    const fetch = createSafeFetch({
      allowedHosts: this.env.BYOK_VAULT_ALLOWED_HOSTS,
      ...(settings.caCertificate ? { caCertificate: settings.caCertificate } : {}),
    });
    const namespace = settings.namespace ? { namespace: settings.namespace } : {};
    const common = {
      address: settings.address,
      mount: settings.mount,
      keyName: settings.keyName,
      providerId: CUSTOMER_TRANSIT_PROVIDER_ID,
      fetch,
      ...namespace,
    };
    if ('token' in credential) {
      return new OpenBaoTransitProvider({
        ...common,
        token: () => Promise.resolve(credential.token),
      });
    }
    const tokens = new AppRoleTokenSource({
      address: settings.address,
      mount: settings.approleMount,
      roleId: settings.roleId ?? '',
      secretId: () => Promise.resolve(credential.secretId),
      fetch,
      ...namespace,
    });
    return new OpenBaoTransitProvider({
      ...common,
      token: tokens.token,
      onTokenRefused: () => tokens.forget(),
    });
  }
}
