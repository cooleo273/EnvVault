import {
  KeyAccessDeniedError,
  KeyConfigurationError,
  KeyProviderUnavailableError,
} from '../errors.js';

export interface AppRoleOptions {
  /** Origin of the OpenBao server, already validated by the caller. */
  readonly address: string;
  readonly roleId: string;
  /** Read on every sign in, so a rotated secret id is picked up without a restart. */
  readonly secretId: () => Promise<string>;
  /** Mount path of the AppRole auth method. */
  readonly mount?: string;
  readonly namespace?: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

/** A token this young that is refused was not refused for being old. */
const FRESH_TOKEN_MS = 30_000;
const BACKOFF_FIRST_MS = 5_000;
const BACKOFF_MAX_MS = 300_000;

/**
 * Signs in with AppRole and keeps the token until shortly before it expires.
 * Concurrent callers share one sign in. The token lives only in this object.
 *
 * A sign in that fails is not repeated at once. The failure is handed to
 * every caller until a wait has passed, and the wait doubles each time, up to
 * five minutes. A revoked credential therefore costs the provider a handful
 * of requests an hour, however many requests the API serves.
 */
export class AppRoleTokenSource {
  readonly #options: AppRoleOptions;
  #token: { value: string; issuedAt: number; renewAt: number } | null = null;
  #pending: Promise<string> | null = null;
  #failure: { error: Error; until: number; wait: number } | null = null;

  constructor(options: AppRoleOptions) {
    this.#options = options;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  /**
   * Drops the held token after the provider refused it, so the next call
   * signs in again. A token issued moments ago is kept: signing in again
   * would return an equally refused one, once per request.
   */
  forget(): boolean {
    if (!this.#token) return false;
    if (this.#now() - this.#token.issuedAt < FRESH_TOKEN_MS) return false;
    this.#token = null;
    return true;
  }

  token = (): Promise<string> => {
    const now = this.#now();
    if (this.#token && now < this.#token.renewAt) return Promise.resolve(this.#token.value);
    if (this.#failure && now < this.#failure.until) return Promise.reject(this.#failure.error);
    this.#pending ??= this.#login()
      .then((token) => {
        this.#failure = null;
        return token;
      })
      .catch((error: unknown) => {
        const wait = Math.min(BACKOFF_MAX_MS, (this.#failure?.wait ?? BACKOFF_FIRST_MS / 2) * 2);
        const failure = error instanceof Error ? error : new KeyProviderUnavailableError();
        this.#failure = { error: failure, until: this.#now() + wait, wait };
        throw failure;
      })
      .finally(() => {
        this.#pending = null;
      });
    return this.#pending;
  };

  async #login(): Promise<string> {
    const { address, mount = 'approle', namespace } = this.#options;
    let response: Response;
    let body: unknown;
    try {
      response = await (this.#options.fetch ?? fetch)(`${address}/v1/auth/${mount}/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(namespace ? { 'x-vault-namespace': namespace } : {}),
        },
        body: JSON.stringify({
          role_id: this.#options.roleId,
          secret_id: await this.#options.secretId(),
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.#options.timeoutMs ?? 5_000),
      });
      body = response.ok ? await response.json() : null;
    } catch (error) {
      // A destination that may not be reached at all is a settings fault, not an outage.
      if (error instanceof KeyConfigurationError) throw error;
      throw new KeyProviderUnavailableError();
    }
    if (response.status === 400 || response.status === 403 || response.status === 404) {
      throw new KeyAccessDeniedError();
    }
    const auth = (body as { auth?: { client_token?: unknown; lease_duration?: unknown } } | null)
      ?.auth;
    if (!response.ok || typeof auth?.client_token !== 'string' || auth.client_token === '') {
      throw new KeyProviderUnavailableError();
    }
    const seconds = typeof auth.lease_duration === 'number' ? auth.lease_duration : 0;
    // Signing in again at 80% of the lease leaves room for a slow provider.
    const renewAt = (this.#options.now ?? Date.now)() + Math.max(0, seconds) * 800;
    this.#token = {
      value: auth.client_token,
      issuedAt: (this.#options.now ?? Date.now)(),
      renewAt,
    };
    return auth.client_token;
  }
}
