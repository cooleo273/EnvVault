import { randomBytes, timingSafeEqual } from 'node:crypto';
import { AAD_DOMAINS, encodeAad } from '../aad.js';
import { DATA_KEY_BYTES, DataKey } from '../data-key.js';
import {
  CryptoInputError,
  DecryptionError,
  KeyAccessDeniedError,
  KeyConfigurationError,
  KeyNotFoundError,
} from '../errors.js';
import { encodeProviderContext } from '../kek/context.js';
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
import { TransitClient, type TransitClientOptions, transitKeyVersion } from './transit-client.js';

export const OPENBAO_PROVIDER_ID = 'openbao';

/** What a root provider wraps: workspace keys, and the credentials of customer key providers. */
const ROOT_PURPOSES: ReadonlySet<string> = new Set(['workspace-kek', 'provider-credential']);

export interface OpenBaoProviderOptions extends TransitClientOptions {
  /**
   * The id stored with what this provider wraps. The platform's instance
   * keeps the default; a customer's own instance gets another, so a wrapping
   * made by one is never presented to the other.
   */
  readonly providerId?: string;
  /**
   * Called when the provider refuses the token. Returns whether a new sign in
   * is worth trying; the call is then repeated once, and never more.
   */
  readonly onTokenRefused?: () => boolean;
}

/**
 * Root key provider backed by a derived Transit key in OpenBao (or Vault).
 * The key never leaves the server: this class only asks it to wrap and unwrap
 * workspace KEKs. It wraps nothing else, so a data key is never sent there.
 *
 * The API's policy cannot read, rotate or configure the key. What this class
 * knows about versions comes from the ciphertexts it gets back.
 */
export class OpenBaoTransitProvider implements KeyManagementProvider {
  readonly providerId: string;
  readonly #transit: TransitClient;
  readonly #keyId: string;
  readonly #onTokenRefused: (() => boolean) | undefined;
  #activeVersion: number | null = null;

  constructor(options: OpenBaoProviderOptions) {
    assertServerRuntime();
    this.providerId = options.providerId ?? OPENBAO_PROVIDER_ID;
    this.#transit = new TransitClient(options);
    this.#keyId = `${options.mount}/${options.keyName}`;
    this.#onTokenRefused = options.onTokenRefused;
  }

  /** One retry after a refusal: a token can expire between two calls. */
  async #withToken<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof KeyAccessDeniedError) || !this.#onTokenRefused?.()) throw error;
      return call();
    }
  }

  #context(context: DataKeyContext): Buffer {
    if (!ROOT_PURPOSES.has(context.purpose)) {
      throw new CryptoInputError('This key provider wraps workspace keys only');
    }
    return encodeProviderContext(context);
  }

  async validateKeyConfiguration(): Promise<KeyConfigurationReport> {
    const probe = randomBytes(DATA_KEY_BYTES);
    const context = encodeAad(AAD_DOMAINS.selfTest, [
      ['provider', this.providerId],
      ['keyId', this.#keyId],
    ]);
    try {
      const wrapped = await this.#withToken(() => this.#transit.encrypt(probe, context));
      const opened = await this.#withToken(() =>
        this.#transit.decrypt(wrapped.ciphertext, context),
      );
      const same = opened.length === probe.length && timingSafeEqual(opened, probe);
      opened.fill(0);
      if (!same) throw new KeyConfigurationError('Key self-test failed');
      this.#activeVersion = wrapped.keyVersion;
      // Older versions cannot be counted without reading the key, which the policy forbids.
      return {
        providerId: this.providerId,
        active: { keyId: this.#keyId, keyVersion: wrapped.keyVersion },
        usableVersions: 1,
      };
    } finally {
      probe.fill(0);
    }
  }

  async getActiveKeyVersion(): Promise<KeyReference> {
    if (this.#activeVersion === null) await this.validateKeyConfiguration();
    return { keyId: this.#keyId, keyVersion: this.#activeVersion ?? 0 };
  }

  /** Empty: key metadata is not readable with the API's policy. */
  listKeyMetadata(): Promise<readonly KeyMetadata[]> {
    return Promise.resolve([]);
  }

  async generateDataKey(context: DataKeyContext): Promise<GeneratedDataKey> {
    const providerContext = this.#context(context);
    const dataKey = DataKey.fromBytes(randomBytes(DATA_KEY_BYTES));
    try {
      return { dataKey, wrapped: await this.#wrap(dataKey, providerContext) };
    } catch (error) {
      dataKey.destroy();
      throw error;
    }
  }

  wrapDataKey(dataKey: DataKey, context: DataKeyContext): Promise<WrappedDataKey> {
    return this.#wrap(dataKey, this.#context(context));
  }

  async #wrap(dataKey: DataKey, providerContext: Buffer): Promise<WrappedDataKey> {
    // The provider needs its own copy for the length of the request.
    const material = dataKey.use((bytes) => Buffer.from(bytes));
    try {
      const wrapped = await this.#withToken(() => this.#transit.encrypt(material, providerContext));
      this.#activeVersion = Math.max(this.#activeVersion ?? 0, wrapped.keyVersion);
      return {
        providerId: this.providerId,
        keyId: this.#keyId,
        keyVersion: wrapped.keyVersion,
        wrappedKey: Buffer.from(wrapped.ciphertext, 'utf8'),
      };
    } finally {
      material.fill(0);
    }
  }

  async unwrapDataKey(wrapped: WrappedDataKey, context: DataKeyContext): Promise<DataKey> {
    const providerContext = this.#context(context);
    if (wrapped.providerId !== this.providerId || wrapped.keyId !== this.#keyId) {
      throw new KeyNotFoundError();
    }
    const ciphertext = wrapped.wrappedKey.toString('utf8');
    // The stored version and the one inside the ciphertext must agree; never pick one.
    if (transitKeyVersion(ciphertext) !== wrapped.keyVersion) throw new DecryptionError();
    const material = await this.#withToken(() =>
      this.#transit.decrypt(ciphertext, providerContext),
    );
    if (material.length !== DATA_KEY_BYTES) {
      material.fill(0);
      throw new DecryptionError();
    }
    return DataKey.fromBytes(material);
  }

  /** The Transit key is rotated by an operator in OpenBao, never by the API. */
  rotateWrappingKey(): Promise<KeyReference> {
    return Promise.reject(
      new KeyConfigurationError('This key is rotated by an operator in the key provider'),
    );
  }
}
