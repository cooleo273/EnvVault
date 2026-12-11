import { Inject, Injectable } from '@nestjs/common';
import type { ProviderConfig, RotationProviderInfo } from '@envvault/shared';
import { APP_ENV } from '../../config/config.module.js';
import type { Env } from '../../config/env.js';
import { ManualProvider } from './manual.provider.js';
import { MockProvider } from './mock.provider.js';
import { invalidProvider, type RotationProvider } from './provider.js';
import { VercelTokenProvider } from './vercel-token.provider.js';

/**
 * The rotation providers this API knows. Adding one means writing an adapter
 * against its issuer's documented API and registering it here; a policy can
 * only name a key from this list.
 */
@Injectable()
export class RotationProviders {
  readonly mock: MockProvider;
  private readonly byKey: Map<string, RotationProvider>;

  constructor(@Inject(APP_ENV) env: Env) {
    this.mock = new MockProvider(env.NODE_ENV !== 'production');
    const all: RotationProvider[] = [new ManualProvider(), this.mock, new VercelTokenProvider()];
    this.byKey = new Map(all.map((p) => [p.info.key, p]));
  }

  list(): RotationProviderInfo[] {
    return [...this.byKey.values()].map((p) => p.info);
  }

  /** The adapter for a policy's mode and provider key. A manual credential uses the manual one. */
  resolve(mode: 'MANUAL' | 'MANAGED', key: string | null): RotationProvider {
    const provider = this.byKey.get(mode === 'MANUAL' ? 'manual' : (key ?? ''));
    if (!provider || (mode === 'MANAGED' && provider.info.key === 'manual')) {
      throw invalidProvider('Choose a rotation provider from the list');
    }
    if (!provider.info.available) {
      throw invalidProvider(provider.info.unavailableReason ?? 'This provider is not available');
    }
    return provider;
  }

  check(mode: 'MANUAL' | 'MANAGED', key: string | null, config: ProviderConfig): RotationProvider {
    const provider = this.resolve(mode, key);
    provider.checkConfig(config);
    return provider;
  }
}
