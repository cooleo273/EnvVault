import { KeyConfigurationError, KeyNotFoundError } from '../errors.js';
import type {
  DataKeyContext,
  GeneratedDataKey,
  KeyConfigurationReport,
  KeyManagementProvider,
  KeyMetadata,
  KeyReference,
  WrappedDataKey,
} from '../provider.js';

/**
 * Writes with one provider and reads with that one plus named others, for the
 * time a migration takes. An envelope is opened only by the provider whose id
 * it carries. This is routing, not a fallback: a provider that is not listed
 * is never tried, and a failure of the named one is the answer.
 */
export class MigratingKeyProvider implements KeyManagementProvider {
  readonly providerId: string;
  readonly #write: KeyManagementProvider;
  readonly #byId = new Map<string, KeyManagementProvider>();

  constructor(write: KeyManagementProvider, readOnly: readonly KeyManagementProvider[]) {
    this.providerId = write.providerId;
    this.#write = write;
    for (const provider of [write, ...readOnly]) {
      if (this.#byId.has(provider.providerId)) {
        throw new KeyConfigurationError('Two key providers share one id');
      }
      this.#byId.set(provider.providerId, provider);
    }
  }

  reads(providerId: string): boolean {
    return this.#byId.has(providerId);
  }

  generateDataKey(context: DataKeyContext): Promise<GeneratedDataKey> {
    return this.#write.generateDataKey(context);
  }

  wrapDataKey(...args: Parameters<KeyManagementProvider['wrapDataKey']>): Promise<WrappedDataKey> {
    return this.#write.wrapDataKey(...args);
  }

  unwrapDataKey(
    wrapped: WrappedDataKey,
    context: DataKeyContext,
  ): ReturnType<KeyManagementProvider['unwrapDataKey']> {
    const provider = this.#byId.get(wrapped.providerId);
    if (!provider) return Promise.reject(new KeyNotFoundError());
    return provider.unwrapDataKey(wrapped, context);
  }

  getActiveKeyVersion(context?: DataKeyContext): Promise<KeyReference> {
    return this.#write.getActiveKeyVersion(context);
  }

  listKeyMetadata(): Promise<readonly KeyMetadata[]> {
    return this.#write.listKeyMetadata();
  }

  validateKeyConfiguration(): Promise<KeyConfigurationReport> {
    return this.#write.validateKeyConfiguration();
  }

  rotateWrappingKey(): Promise<KeyReference> {
    return Promise.reject(new KeyConfigurationError('Keys are not rotated during a migration'));
  }
}
