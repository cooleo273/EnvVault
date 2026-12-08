import { randomBytes } from 'node:crypto';
import type { ProviderConfig, RotationProviderInfo, ValidationStatus } from '@envvault/shared';
import {
  type CreatedCredential,
  type ExternalCredentialState,
  invalidProvider,
  type ProviderContext,
  type RotationProvider,
  RotationProviderError,
  type ValidationOutcome,
} from './provider.js';

const OPERATIONS = ['create', 'validate', 'activate', 'revoke'] as const;
type Operation = (typeof OPERATIONS)[number];
const FAILURES = ['transient', 'permanent', 'timeout'] as const;
const VALIDITY = ['valid', 'invalid', 'expired', 'insufficient_scope'] as const;
const DAY_MS = 86_400_000;

interface MockCredential {
  id: string;
  rotationId: string;
  secretId: string;
  value: string;
  state: ExternalCredentialState;
  expiresAt: Date | null;
}

const VALIDATION: Record<(typeof VALIDITY)[number], ValidationStatus> = {
  valid: 'VALID',
  invalid: 'INVALID',
  expired: 'EXPIRED',
  insufficient_scope: 'INSUFFICIENT_SCOPE',
};

/**
 * An issuer that lives in this process, for development and tests. It keeps
 * credentials in memory, behaves like a real provider would (a credential is
 * PENDING until activated, REVOKED after revocation, and a revoked or unknown
 * one does not validate), and can be told to fail in the ways real ones do.
 *
 * Settings:
 *   failAt        create | validate | activate | revoke
 *   failWith      transient | permanent | timeout (default transient)
 *   failTimes     how often it fails before working (default: always)
 *   validity      what validation reports for the new credential (default valid)
 *   overlap       false: creating the replacement ends the previous credential
 *   ttlDays       the expiry the provider reports for a new credential
 *   idempotent    false: a repeated create issues another credential
 *
 * A timeout at create happens after the credential was issued, as a lost
 * response would: the provider holds a credential EnvVault never received.
 */
export class MockProvider implements RotationProvider {
  private readonly credentials = new Map<string, MockCredential>();
  private readonly failures = new Map<string, number>();
  private sequence = 0;

  constructor(private readonly enabled: boolean) {}

  deduplicatesCreate(config: ProviderConfig): boolean {
    return config.idempotent !== false;
  }

  supportsOverlap(config: ProviderConfig): boolean {
    return config.overlap !== false;
  }

  get info(): RotationProviderInfo {
    return {
      key: 'mock',
      name: 'Mock provider',
      description:
        'An in memory issuer for development and tests. Its credentials open nothing and are lost when the API restarts.',
      available: this.enabled,
      unavailableReason: this.enabled ? null : 'The mock provider is disabled in production.',
      capabilities: {
        create: true,
        validate: true,
        activate: true,
        revoke: true,
        status: true,
        identify: true,
        overlap: true,
        recover: true,
        reportsExpiry: true,
      },
      settings: [
        {
          key: 'failAt',
          label: 'Fail at',
          type: 'choice',
          choices: [...OPERATIONS],
          required: false,
        },
        {
          key: 'failWith',
          label: 'Failure',
          type: 'choice',
          choices: [...FAILURES],
          required: false,
        },
        { key: 'failTimes', label: 'Times to fail', type: 'number', choices: [], required: false },
        {
          key: 'validity',
          label: 'Validation result',
          type: 'choice',
          choices: [...VALIDITY],
          required: false,
        },
        {
          key: 'overlap',
          label: 'Old and new valid together',
          type: 'boolean',
          choices: [],
          required: false,
        },
        {
          key: 'ttlDays',
          label: 'Reported lifetime in days',
          type: 'number',
          choices: [],
          required: false,
        },
        {
          key: 'idempotent',
          label: 'Deduplicate creation',
          type: 'boolean',
          choices: [],
          required: false,
        },
      ],
    };
  }

  checkConfig(config: ProviderConfig): void {
    if (!this.enabled) throw invalidProvider('The mock provider is disabled in production');
    const choice = (key: string, allowed: readonly string[]) => {
      const value = config[key];
      if (value !== undefined && !(typeof value === 'string' && allowed.includes(value))) {
        throw invalidProvider(`Use one of: ${allowed.join(', ')}`, `providerConfig.${key}`);
      }
    };
    const known = new Set(this.info.settings.map((s) => s.key));
    for (const key of Object.keys(config)) {
      if (!known.has(key)) throw invalidProvider('Unknown setting', `providerConfig.${key}`);
    }
    choice('failAt', OPERATIONS);
    choice('failWith', FAILURES);
    choice('validity', VALIDITY);
    for (const key of ['overlap', 'idempotent']) {
      if (config[key] !== undefined && typeof config[key] !== 'boolean') {
        throw invalidProvider('Use true or false', `providerConfig.${key}`);
      }
    }
    for (const [key, max] of [
      ['failTimes', 100],
      ['ttlDays', 3650],
    ] as const) {
      const value = config[key];
      if (
        value !== undefined &&
        !(typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max)
      ) {
        throw invalidProvider(
          `Use a whole number from 1 to ${String(max)}`,
          `providerConfig.${key}`,
        );
      }
    }
  }

  /** Whether this operation is set to fail now. Counts the failure when it is. */
  private failing(ctx: ProviderContext, operation: Operation): (typeof FAILURES)[number] | null {
    if (ctx.config.failAt !== operation) return null;
    const key = `${ctx.rotationId}:${operation}`;
    const seen = this.failures.get(key) ?? 0;
    const times = typeof ctx.config.failTimes === 'number' ? ctx.config.failTimes : Infinity;
    if (seen >= times) return null;
    this.failures.set(key, seen + 1);
    const kind = ctx.config.failWith;
    return kind === 'permanent' || kind === 'timeout' ? kind : 'transient';
  }

  private fail(kind: (typeof FAILURES)[number]): never {
    if (kind === 'permanent') throw new RotationProviderError('PERMANENT', 'PROVIDER_REFUSED');
    if (kind === 'timeout') throw new RotationProviderError('UNCERTAIN', 'PROVIDER_TIMEOUT');
    throw new RotationProviderError('TRANSIENT', 'PROVIDER_UNAVAILABLE');
  }

  private issued(ctx: ProviderContext): MockCredential | undefined {
    return [...this.credentials.values()].find((c) => c.rotationId === ctx.rotationId);
  }

  private issue(ctx: ProviderContext): MockCredential {
    this.sequence += 1;
    const credential: MockCredential = {
      id: `mock_cred_${String(this.sequence)}_${randomBytes(4).toString('hex')}`,
      rotationId: ctx.rotationId,
      secretId: ctx.secretId,
      value: `mock_${randomBytes(24).toString('hex')}`,
      state: 'PENDING',
      expiresAt:
        typeof ctx.config.ttlDays === 'number'
          ? new Date(Date.now() + ctx.config.ttlDays * DAY_MS)
          : null,
    };
    if (ctx.config.overlap === false) {
      for (const other of this.credentials.values()) {
        if (other.secretId === ctx.secretId && other.state === 'ACTIVE') other.state = 'REVOKED';
      }
    }
    this.credentials.set(credential.id, credential);
    return credential;
  }

  create(ctx: ProviderContext): Promise<CreatedCredential> {
    const failure = this.failing(ctx, 'create');
    if (failure === 'transient' || failure === 'permanent') this.fail(failure);
    const existing = ctx.config.idempotent === false ? undefined : this.issued(ctx);
    const credential = existing ?? this.issue(ctx);
    if (failure === 'timeout') this.fail(failure);
    return Promise.resolve({
      value: credential.value,
      externalId: credential.id,
      expiresAt: credential.expiresAt,
    });
  }

  validate(
    ctx: ProviderContext,
    input: { value: string; externalId: string | null },
  ): Promise<ValidationOutcome> {
    const failure = this.failing(ctx, 'validate');
    if (failure) return Promise.resolve({ status: 'ERROR' });
    const credential = input.externalId ? this.credentials.get(input.externalId) : undefined;
    if (credential?.value !== input.value || credential.state === 'REVOKED') {
      return Promise.resolve({ status: 'INVALID' });
    }
    if (credential.expiresAt && credential.expiresAt.getTime() <= Date.now()) {
      return Promise.resolve({ status: 'EXPIRED' });
    }
    const validity = ctx.config.validity;
    const status =
      typeof validity === 'string' && validity in VALIDATION
        ? VALIDATION[validity as keyof typeof VALIDATION]
        : 'VALID';
    return Promise.resolve({ status, expiresAt: credential.expiresAt });
  }

  activate(ctx: ProviderContext, externalId: string): Promise<void> {
    const failure = this.failing(ctx, 'activate');
    if (failure) this.fail(failure);
    const credential = this.credentials.get(externalId);
    if (!credential || credential.state === 'REVOKED') {
      throw new RotationProviderError('PERMANENT', 'PROVIDER_CREDENTIAL_NOT_FOUND');
    }
    credential.state = 'ACTIVE';
    return Promise.resolve();
  }

  revoke(ctx: ProviderContext, externalId: string): Promise<void> {
    const failure = this.failing(ctx, 'revoke');
    if (failure) this.fail(failure);
    const credential = this.credentials.get(externalId);
    // Revoking what is already gone succeeds, as it does at real providers.
    if (credential) credential.state = 'REVOKED';
    return Promise.resolve();
  }

  status(_ctx: ProviderContext, externalId: string): Promise<ExternalCredentialState> {
    return Promise.resolve(this.credentials.get(externalId)?.state ?? 'NOT_FOUND');
  }

  identify(ctx: ProviderContext): Promise<string | null> {
    return Promise.resolve(this.issued(ctx)?.id ?? null);
  }

  /** For tests: what the provider holds for a secret, without values. */
  inspect(secretId: string): { id: string; state: ExternalCredentialState; rotationId: string }[] {
    return [...this.credentials.values()]
      .filter((c) => c.secretId === secretId)
      .map(({ id, state, rotationId }) => ({ id, state, rotationId }));
  }

  /** For tests: registers a credential as if it had been issued before EnvVault managed it. */
  seed(secretId: string, value: string): string {
    this.sequence += 1;
    const id = `mock_cred_${String(this.sequence)}_seed`;
    this.credentials.set(id, {
      id,
      rotationId: `seed:${id}`,
      secretId,
      value,
      state: 'ACTIVE',
      expiresAt: null,
    });
    return id;
  }
}
