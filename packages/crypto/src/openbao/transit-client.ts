import {
  CryptoInputError,
  DecryptionError,
  KeyAccessDeniedError,
  KeyConfigurationError,
  KeyProviderUnavailableError,
} from '../errors.js';

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// Transit ciphertext: the literal prefix, the key version, then base64.
const CIPHERTEXT_PATTERN = /^vault:v([1-9][0-9]{0,8}):[A-Za-z0-9+/]+={0,2}$/;
const MAX_RESPONSE_BYTES = 64 * 1024;

export interface TransitClientOptions {
  /** Base address, for example `https://openbao.internal:8200`. */
  readonly address: string;
  /** Mount path of the Transit engine. */
  readonly mount: string;
  /** Name of the Transit key. */
  readonly keyName: string;
  /** Returns a token for each request, so renewal stays outside this class. */
  readonly token: () => Promise<string>;
  readonly namespace?: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

export interface TransitCiphertext {
  readonly ciphertext: string;
  /** The Transit key version that produced it, read from the ciphertext. */
  readonly keyVersion: number;
}

/** Reads the key version out of a Transit ciphertext, refusing anything else. */
export function transitKeyVersion(ciphertext: string): number {
  const match = CIPHERTEXT_PATTERN.exec(ciphertext);
  if (!match?.[1]) throw new KeyConfigurationError('The key provider returned an unknown format');
  return Number(match[1]);
}

/**
 * The two Transit calls EnvVault makes: encrypt and decrypt under one named,
 * derived key. Errors carry a category only: no address, token, path or
 * response text ever leaves this class.
 */
export class TransitClient {
  readonly #base: string;
  readonly #options: TransitClientOptions;

  constructor(options: TransitClientOptions) {
    let url: URL;
    try {
      url = new URL(options.address);
    } catch {
      throw new KeyConfigurationError('The key provider address is not a valid URL');
    }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
      throw new KeyConfigurationError('The key provider address must use https');
    }
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
      throw new KeyConfigurationError('The key provider address must be a plain origin');
    }
    for (const name of [options.mount, options.keyName]) {
      if (!NAME_PATTERN.test(name)) {
        throw new KeyConfigurationError('The key provider mount or key name is not valid');
      }
    }
    this.#base = `${url.origin}/v1/${options.mount}`;
    this.#options = options;
  }

  async encrypt(plaintext: Buffer, context: Buffer): Promise<TransitCiphertext> {
    if (context.length === 0) throw new CryptoInputError('A key context is required');
    const data = await this.#call('encrypt', {
      plaintext: plaintext.toString('base64'),
      context: context.toString('base64'),
    });
    const ciphertext: unknown = data.ciphertext;
    if (typeof ciphertext !== 'string') {
      throw new KeyConfigurationError('The key provider returned an unknown format');
    }
    return { ciphertext, keyVersion: transitKeyVersion(ciphertext) };
  }

  async decrypt(ciphertext: string, context: Buffer): Promise<Buffer> {
    if (context.length === 0) throw new CryptoInputError('A key context is required');
    transitKeyVersion(ciphertext);
    const data = await this.#call('decrypt', {
      ciphertext,
      context: context.toString('base64'),
    });
    const plaintext: unknown = data.plaintext;
    if (typeof plaintext !== 'string') {
      throw new KeyConfigurationError('The key provider returned an unknown format');
    }
    return Buffer.from(plaintext, 'base64');
  }

  async #call(operation: 'encrypt' | 'decrypt', body: object): Promise<Record<string, unknown>> {
    let response: Response;
    let text: string;
    try {
      const token = await this.#options.token();
      response = await (this.#options.fetch ?? fetch)(
        `${this.#base}/${operation}/${this.#options.keyName}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-vault-token': token,
            ...(this.#options.namespace ? { 'x-vault-namespace': this.#options.namespace } : {}),
          },
          body: JSON.stringify(body),
          // A redirect could carry the token and the key somewhere else.
          redirect: 'error',
          signal: AbortSignal.timeout(this.#options.timeoutMs ?? 5_000),
        },
      );
      text = await response.text();
    } catch (error) {
      // Refused access and a destination that may not be reached keep their own category.
      if (error instanceof KeyAccessDeniedError || error instanceof KeyConfigurationError) {
        throw error;
      }
      throw new KeyProviderUnavailableError();
    }
    if (response.status === 403 || response.status === 404) throw new KeyAccessDeniedError();
    if (response.status === 400) {
      // Transit answers 400 both for a ciphertext that does not authenticate
      // under this context and for a request it cannot accept.
      throw operation === 'decrypt' ? new DecryptionError() : new KeyConfigurationError();
    }
    if (!response.ok) throw new KeyProviderUnavailableError();
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new KeyConfigurationError('The key provider returned an unknown format');
    }
    try {
      const parsed = JSON.parse(text) as { data?: unknown };
      if (typeof parsed.data === 'object' && parsed.data !== null) {
        return parsed.data as Record<string, unknown>;
      }
    } catch {
      // Falls through to the same refusal as any other unexpected body.
    }
    throw new KeyConfigurationError('The key provider returned an unknown format');
  }
}
