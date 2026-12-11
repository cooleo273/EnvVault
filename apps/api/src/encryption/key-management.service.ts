import { Inject, Injectable, type OnApplicationShutdown, Optional } from '@nestjs/common';
import {
  EncryptionNotConfiguredError,
  type KeyManagementProvider,
  type KeyMetadata,
  type KeyReference,
  LocalKeyProvider,
} from '@envvault/crypto';
import { DatabaseService } from '../database/database.service.js';
import type { EncryptionRuntime } from './encryption.config.js';

export const ENCRYPTION_RUNTIME = Symbol('ENCRYPTION_RUNTIME');
const ROOT_PROBE_TTL_MS = 15_000;

export type EncryptionStatus =
  | { readonly status: 'disabled' }
  | {
      readonly status: 'ready';
      readonly providerId: string;
      readonly active: KeyReference;
      readonly keys: readonly KeyMetadata[];
    };

/**
 * Server-side access to the key provider for trusted backend services. Exposes
 * metadata only; master keys never leave the provider. Rotation is an
 * operator task (`pnpm crypto:rotate:dev`) and is intentionally not offered here.
 */
@Injectable()
export class KeyManagementService implements OnApplicationShutdown {
  private probe: { usable: boolean; until: number } | null = null;

  constructor(
    @Inject(ENCRYPTION_RUNTIME) private readonly runtime: EncryptionRuntime,
    @Optional() database?: DatabaseService,
  ) {
    if (runtime.status === 'ready' && database) runtime.workspaceKeys?.attach(database.client);
  }

  get isConfigured(): boolean {
    return this.runtime.status === 'ready';
  }

  /** The provider, or EncryptionNotConfiguredError (fail closed). */
  provider(): KeyManagementProvider {
    if (this.runtime.status !== 'ready') throw new EncryptionNotConfiguredError();
    return this.runtime.provider;
  }

  async status(): Promise<EncryptionStatus> {
    if (this.runtime.status !== 'ready') return { status: 'disabled' };
    // With workspace keys there is no single active key; the root key is what is reported.
    const provider = this.runtime.workspaceKeys?.root ?? this.runtime.provider;
    const [active, keys] = await Promise.all([
      provider.getActiveKeyVersion(),
      provider.listKeyMetadata(),
    ]);
    return { status: 'ready', providerId: provider.providerId, active, keys };
  }

  /**
   * Whether the root key can be used right now. A provider outside this
   * process is asked to wrap and unwrap a probe; the answer is kept for a few
   * seconds, so readiness probes do not become load on the provider.
   */
  async rootKeyUsable(): Promise<boolean> {
    if (this.runtime.status !== 'ready') return false;
    const external = this.runtime.workspaceKeys?.root;
    if (!external) {
      return this.runtime.provider.getActiveKeyVersion().then(
        () => true,
        () => false,
      );
    }
    const now = Date.now();
    if (this.probe && now < this.probe.until) return this.probe.usable;
    const usable = await external.validateKeyConfiguration().then(
      () => true,
      () => false,
    );
    this.probe = { usable, until: now + ROOT_PROBE_TTL_MS };
    return usable;
  }

  /** True when a key provider outside this process holds the root key. */
  get usesExternalProvider(): boolean {
    return this.runtime.status === 'ready' && this.runtime.workspaceKeys !== undefined;
  }

  /** Drops cached workspace keys, of one workspace or of all. No effect without them. */
  forgetWorkspaceKeys(workspaceId?: string): void {
    this.probe = null;
    if (this.runtime.status === 'ready') this.runtime.workspaceKeys?.cache.flush(workspaceId);
  }

  onApplicationShutdown(): void {
    if (this.runtime.status !== 'ready') return;
    this.runtime.workspaceKeys?.cache.destroy();
    if (this.runtime.provider instanceof LocalKeyProvider) this.runtime.provider.destroy();
  }
}
