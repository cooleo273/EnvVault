import { KeyAccessDeniedError, KeyProviderUnavailableError } from '../errors.js';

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

/**
 * Signs in with AppRole and keeps the token until shortly before it expires.
 * Concurrent callers share one sign in. The token lives only in this object.
 */
export class AppRoleTokenSource {
  readonly #options: AppRoleOptions;
  #token: { value: string; renewAt: number } | null = null;
  #pending: Promise<string> | null = null;

  constructor(options: AppRoleOptions) {
    this.#options = options;
  }

  /** Drops the held token, so the next call signs in again. */
  forget(): void {
    this.#token = null;
  }

  token = (): Promise<string> => {
    const now = (this.#options.now ?? Date.now)();
    if (this.#token && now < this.#token.renewAt) return Promise.resolve(this.#token.value);
    this.#pending ??= this.#login().finally(() => {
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
    } catch {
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
    this.#token = { value: auth.client_token, renewAt };
    return auth.client_token;
  }
}
