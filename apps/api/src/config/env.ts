import { isAbsolute } from 'node:path';
import { SECRET_TRANSFER_CEILINGS, SECRET_TRANSFER_DEFAULTS } from '@envvault/shared';
import { z } from 'zod';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

const booleanString = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const originSchema = z.url({ protocol: /^https?$/ }).transform((value) => new URL(value).origin);

/** Absolute http(s) URL without a trailing slash. */
const baseUrlSchema = z.url({ protocol: /^https?$/ }).transform((value) => {
  let trimmed = value;
  while (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
  return trimmed;
});

function isLocalHost(url: string): boolean {
  const { hostname } = new URL(url);
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_HOST: z.string().min(1).default('127.0.0.1'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    /** A suspended Neon compute can take a few seconds to accept connections. */
    DATABASE_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
    /** Client side limit per query; long bulk transactions use one statement per batch. */
    DATABASE_QUERY_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).optional(),
    /** Comma-separated list of exact browser origins allowed to call the API. */
    CORS_ORIGINS: z
      .string()
      .min(1)
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean),
      )
      .pipe(z.array(originSchema).min(1)),
    RATE_LIMIT_TTL_SECONDS: z.coerce.number().int().positive().default(60),
    /**
     * Per client address. Browser traffic reaches the API from the web
     * server, so this is a coarse outer bound shared by all its users; the
     * per user limits below are the real control.
     */
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(1000),
    /** Requests per minute per authenticated user, across all routes. */
    RATE_LIMIT_USER_MAX: z.coerce.number().int().min(10).max(100_000).default(600),
    /**
     * `memory` counts per API instance; `redis` shares counters between
     * instances (required for more than one instance).
     */
    RATE_LIMIT_STORE: z.enum(['memory', 'redis']).default('memory'),
    REDIS_URL: z.url({ protocol: /^rediss?$/ }).optional(),
    RATE_LIMIT_KEY_PREFIX: z
      .string()
      .regex(/^[a-z0-9:_-]{1,64}$/)
      .default('envvault:rl:'),
    /** Per-minute limit for sensitive endpoints (invitation tokens), per client. */
    RATE_LIMIT_SENSITIVE_MAX: z.coerce.number().int().positive().default(20),
    /** Enable only when running behind a trusted reverse proxy / load balancer. */
    TRUST_PROXY: booleanString.default(false),

    /*
     * Neon Auth (managed Better Auth). Each Neon branch has its own Auth URL;
     * development and production MUST point at different branches. Tokens are
     * only accepted from the configured issuer, so a token issued by another
     * branch (e.g. development) is rejected by production.
     */
    /** Auth URL from Neon Console → Auth → Configuration, e.g. https://ep-xxx.neonauth.<region>.aws.neon.tech/neondb/auth */
    NEON_AUTH_BASE_URL: baseUrlSchema,
    /**
     * Optional; defaults to <base>/.well-known/jwks.json. Must share the origin
     * of NEON_AUTH_BASE_URL so keys and issuer always come from the same branch.
     */
    NEON_AUTH_JWKS_URL: z.url({ protocol: /^https?$/ }).optional(),
    /** Expected `aud`. Default: origin of NEON_AUTH_BASE_URL (per Neon docs). */
    NEON_AUTH_AUDIENCE: z.string().min(1).optional(),
    /** Neon Auth access tokens live 15 minutes; older tokens are rejected. */
    AUTH_MAX_TOKEN_AGE_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    AUTH_CLOCK_TOLERANCE_SECONDS: z.coerce.number().int().min(0).max(60).default(5),
    /** Lifetime of a step-up ("sudo mode") grant after re-verifying credentials. */
    AUTH_STEP_UP_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
    /**
     * Web app origin registered as a trusted domain in Neon Auth. Sent as the
     * Origin when the API ends the temporary session created during step-up.
     * Default: first CORS origin.
     */
    AUTH_TRUSTED_ORIGIN: originSchema.optional(),
    /**
     * Public origin of the web app, used to build invitation links.
     * Default: first CORS origin.
     */
    APP_BASE_URL: originSchema.optional(),
    /** Lifetime of a workspace invitation (default 7 days, at most 30). */
    INVITATION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(168),
    /**
     * Outbound email provider. Only `none` exists today: invitations are not
     * emailed and the API says so (`delivery.status = not_configured`).
     */
    EMAIL_PROVIDER: z.enum(['none']).default('none'),

    /*
     * Envelope encryption (see docs/key-management.md). `none` disables secret
     * encryption: nothing can be encrypted and no key is ever generated
     * implicitly. `local` is the self-managed development keyring and is
     * refused in production.
     */
    ENCRYPTION_PROVIDER: z.enum(['none', 'local', 'openbao']).default('none'),
    /** Absolute path of the keyring created by `pnpm crypto:init:dev`. */
    ENCRYPTION_KEYRING_FILE: z.string().min(1).optional(),
    /** Alternative to the file: base64 of the keyring JSON (server-side secret). */
    ENCRYPTION_LOCAL_KEYRING: z.string().min(1).optional(),
    /**
     * Production only: the operator accepts that keys are self managed (a
     * file on the API host, no HSM, no independent key use log). Without it a
     * production API refuses to start with the local provider.
     */
    ENCRYPTION_SELF_MANAGED_ACKNOWLEDGED: booleanString.default(false),

    /*
     * `openbao`: the platform key is a Transit key in a self hosted OpenBao
     * (docs/design/key-management.md). The API signs in with AppRole and only
     * asks for workspace keys to be wrapped and unwrapped. Development and CI
     * only for now.
     */
    OPENBAO_ADDR: z.url({ protocol: /^https?$/ }).optional(),
    OPENBAO_NAMESPACE: z.string().min(1).max(200).optional(),
    OPENBAO_TRANSIT_MOUNT: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
      .default('transit'),
    OPENBAO_TRANSIT_KEY: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
      .optional(),
    OPENBAO_APPROLE_MOUNT: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
      .default('approle'),
    OPENBAO_ROLE_ID: z.string().min(1).max(200).optional(),
    /** Absolute path of a file holding the AppRole secret id. Read at every sign in. */
    OPENBAO_SECRET_ID_FILE: z.string().min(1).optional(),
    /** How long an unwrapped workspace key stays in memory. Also the delay of a revocation. */
    ENCRYPTION_KEK_CACHE_TTL_SECONDS: z.coerce.number().int().min(30).max(900).default(300),
    /**
     * With `openbao`, during migration only: the old keyring, used to read
     * envelopes that still name it. Nothing is written with it.
     */
    ENCRYPTION_LEGACY_KEYRING_FILE: z.string().min(1).optional(),
    /**
     * Lets a workspace put its key under its own Vault or OpenBao Transit key.
     * Off by default; needs ENCRYPTION_PROVIDER=openbao, because the
     * credential for the customer's provider is sealed under the platform root.
     */
    BYOK_VAULT_ENABLED: booleanString.default(false),
    /**
     * Hostnames of customer key providers that may resolve to a private or
     * loopback address (a Vault on an internal network). Exact names, comma
     * separated. Every other name must resolve to public addresses only.
     */
    BYOK_VAULT_ALLOWED_HOSTS: z
      .string()
      .default('')
      .transform((value) =>
        value
          .split(',')
          .map((host) => host.trim().toLowerCase())
          .filter((host) => host !== ''),
      ),

    /*
     * HMAC keys for audit seals and idempotency fingerprints, created with
     * `pnpm ops integrity:init-key`. Kept outside the database. Required in
     * production; without it development seals nothing.
     */
    INTEGRITY_KEY_FILE: z.string().min(1).optional(),
    /** Seconds between audit sealing passes; 0 turns the background sealer off. */
    AUDIT_SEAL_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(3600).default(30),
    /** Seconds between polls for queued maintenance jobs (retention); 0 turns the worker off. */
    MAINTENANCE_POLL_SECONDS: z.coerce.number().int().min(0).max(3600).default(15),
    /** Seconds between integration worker passes; 0 turns the worker and scheduler off. */
    INTEGRATION_WORKER_POLL_SECONDS: z.coerce.number().int().min(0).max(3600).default(5),
    /**
     * Seconds between collaboration sweeps (expired change requests, temporary
     * access and shares); 0 turns the sweep off. Expiry itself never depends on
     * it: an expired grant or share is refused on every request.
     */
    COLLABORATION_SWEEP_SECONDS: z.coerce.number().int().min(0).max(3600).default(30),
    /** Longest temporary access a person can be granted, in hours (ceiling 720). */
    TEMPORARY_ACCESS_MAX_HOURS: z.coerce.number().int().min(1).max(720).default(72),
    /** Change request creations, revisions, decisions and applies by one user, per minute. */
    CHANGE_REQUEST_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(30),
    /** Comments by one user, per minute. */
    COMMENT_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(30),
    /** Secret shares created by one user, per minute. */
    SECRET_SHARE_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(20),
    /** Shared values opened by one signed in user, per minute, and per share. */
    SECRET_SHARE_RETRIEVE_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(20),
    SECRET_SHARE_RETRIEVE_RESOURCE_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(10),
    /**
     * Seconds between lifecycle worker passes (rotations, expiry warnings,
     * detection rules, alert escalation); 0 turns the worker off. Expiry status
     * never depends on it: it is computed from the recorded date on every read.
     */
    LIFECYCLE_WORKER_POLL_SECONDS: z.coerce.number().int().min(0).max(3600).default(15),
    /** Rotations one instance runs at a time. */
    LIFECYCLE_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(2),
    /** Rotation requests, retries and cancellations by one user, per minute. */
    ROTATION_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(20),
    /** Name searches across a workspace by one user, per minute. */
    SEARCH_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(120),
    /** Sync jobs one instance runs at a time. */
    INTEGRATION_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(2),
    /** Minutes between scheduled connection checks; 0 turns them off. Failures back off from this. */
    INTEGRATION_HEALTH_CHECK_MINUTES: z.coerce.number().int().min(0).max(1440).default(60),

    /*
     * Bulk secret operations (docs/secrets.md). Each limit may be lowered,
     * never raised past the ceiling in @envvault/shared.
     */
    SECRET_IMPORT_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(SECRET_TRANSFER_CEILINGS.importBytes)
      .default(SECRET_TRANSFER_DEFAULTS.importBytes),
    SECRET_IMPORT_MAX_ENTRIES: z.coerce
      .number()
      .int()
      .min(1)
      .max(SECRET_TRANSFER_CEILINGS.importEntries)
      .default(SECRET_TRANSFER_DEFAULTS.importEntries),
    SECRET_BULK_MAX_ITEMS: z.coerce
      .number()
      .int()
      .min(1)
      .max(SECRET_TRANSFER_CEILINGS.bulkItems)
      .default(SECRET_TRANSFER_DEFAULTS.bulkItems),
    SECRET_EXPORT_MAX_ITEMS: z.coerce
      .number()
      .int()
      .min(1)
      .max(SECRET_TRANSFER_CEILINGS.exportItems)
      .default(SECRET_TRANSFER_DEFAULTS.exportItems),
    /*
     * Per user limits for value reads, per minute. Kept in the throttler's
     * storage, which is in memory and per instance unless a shared store is
     * configured.
     */
    SECRET_REVEAL_RATE_LIMIT: z.coerce.number().int().min(1).max(10_000).default(60),
    /** Reveals of one variable (any of its versions) by one user, per minute. */
    SECRET_REVEAL_RESOURCE_RATE_LIMIT: z.coerce.number().int().min(1).max(10_000).default(20),
    /** Exports and value comparing import previews by one user, per minute. */
    SECRET_BULK_READ_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(10),
    /** Import commits by one user, per minute. */
    SECRET_IMPORT_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(10),
    /** Bulk updates, deletes and restores by one user, per minute. */
    SECRET_BULK_WRITE_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(20),
    /** Version rollbacks by one user, per minute. */
    SECRET_ROLLBACK_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(30),
    /** Snapshot restores by one user, per minute. */
    SNAPSHOT_RESTORE_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(5),
    /** Grants, revocations and role changes by one user, per minute. */
    ACCESS_CHANGE_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(30),
    /** Runtime loads (envvault run) by one user, per minute, and per environment. */
    SECRET_RUNTIME_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(30),
    SECRET_RUNTIME_RESOURCE_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(20),
    // Machine identities (docs/service-credentials.md): token exchanges per
    // credential, and runtime loads per identity overall and per environment.
    MACHINE_TOKEN_RATE_LIMIT: z.coerce.number().int().min(1).max(1000).default(30),
    /** GitHub OIDC exchanges per repository per minute (matrix builds exchange once per job). */
    OIDC_TOKEN_RATE_LIMIT: z.coerce.number().int().min(1).max(5000).default(120),
    /**
     * Vercel REST API origin. https only; plain http is accepted only for a
     * loopback mock with NODE_ENV=test.
     */
    VERCEL_API_URL: baseUrlSchema.default('https://api.vercel.com'),
    /** Provider synchronisations per person per minute (each one writes many variables). */
    INTEGRATION_SYNC_RATE_LIMIT: z.coerce.number().int().min(1).max(100).default(10),
    /** Minimum seconds between JWKS refetches triggered by an unknown key id. */
    OIDC_JWKS_COOLDOWN_SECONDS: z.coerce.number().int().min(0).max(600).default(30),
    /**
     * Comma separated OIDC issuers whose tokens may be exchanged (exact match).
     * Default: GitHub Actions. Empty turns OIDC exchange off. A GitHub
     * Enterprise issuer such as https://token.actions.githubusercontent.com/<slug>
     * must be listed explicitly.
     */
    OIDC_TRUSTED_ISSUERS: z
      .string()
      .default('https://token.actions.githubusercontent.com')
      .transform((value) =>
        value
          .split(',')
          .map((issuer) => issuer.trim().replace(/\/+$/, ''))
          .filter((issuer) => issuer.length > 0),
      ),
    MACHINE_RUNTIME_RATE_LIMIT: z.coerce.number().int().min(1).max(5000).default(120),
    MACHINE_RUNTIME_RESOURCE_RATE_LIMIT: z.coerce.number().int().min(1).max(5000).default(60),
    /** Total key and value bytes one runtime response may carry. */
    RUNTIME_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(64 * 1024)
      .max(16 * 1024 * 1024)
      .default(1024 * 1024),
    /** Password confirmations (step up) by one user, per five minutes. */
    STEP_UP_RATE_LIMIT: z.coerce.number().int().min(1).max(100).default(5),
  })
  .superRefine((env, ctx) => {
    // Keys must come from the same Neon Auth branch as the issuer: mixing a
    // JWKS from one branch with another branch's Auth URL is a misconfiguration.
    if (
      env.NEON_AUTH_JWKS_URL !== undefined &&
      new URL(env.NEON_AUTH_JWKS_URL).origin !== new URL(env.NEON_AUTH_BASE_URL).origin
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['NEON_AUTH_JWKS_URL'],
        message: 'must have the same origin as NEON_AUTH_BASE_URL (same Neon Auth branch)',
      });
    }
    if (env.INTEGRITY_KEY_FILE !== undefined && !isAbsolute(env.INTEGRITY_KEY_FILE)) {
      ctx.addIssue({
        code: 'custom',
        path: ['INTEGRITY_KEY_FILE'],
        message: 'must be an absolute path',
      });
    }
    if (env.RATE_LIMIT_STORE === 'redis' && env.REDIS_URL === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['REDIS_URL'],
        message: 'is required when RATE_LIMIT_STORE=redis',
      });
    }
    const keyringSources = [env.ENCRYPTION_KEYRING_FILE, env.ENCRYPTION_LOCAL_KEYRING].filter(
      (value) => value !== undefined,
    ).length;
    if (env.ENCRYPTION_PROVIDER === 'none' && keyringSources > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['ENCRYPTION_PROVIDER'],
        message: 'must be "local" when a keyring is configured (keys are never ignored silently)',
      });
    }
    const openbaoSettings = [
      'OPENBAO_ADDR',
      'OPENBAO_TRANSIT_KEY',
      'OPENBAO_ROLE_ID',
      'OPENBAO_SECRET_ID_FILE',
    ] as const;
    if (env.BYOK_VAULT_ENABLED && env.ENCRYPTION_PROVIDER !== 'openbao') {
      ctx.addIssue({
        code: 'custom',
        path: ['BYOK_VAULT_ENABLED'],
        message: 'needs ENCRYPTION_PROVIDER=openbao',
      });
    }
    if (env.ENCRYPTION_PROVIDER !== 'openbao') {
      for (const name of [...openbaoSettings, 'ENCRYPTION_LEGACY_KEYRING_FILE'] as const) {
        if (env[name] !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [name],
            message: 'is only used with ENCRYPTION_PROVIDER=openbao',
          });
        }
      }
    } else {
      for (const name of openbaoSettings) {
        if (env[name] === undefined) {
          ctx.addIssue({ code: 'custom', path: [name], message: 'is required for openbao' });
        }
      }
      if (keyringSources > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['ENCRYPTION_KEYRING_FILE'],
          message:
            'is not used with openbao; name the old keyring in ENCRYPTION_LEGACY_KEYRING_FILE while migrating',
        });
      }
      for (const name of ['OPENBAO_SECRET_ID_FILE', 'ENCRYPTION_LEGACY_KEYRING_FILE'] as const) {
        const value = env[name];
        if (value !== undefined && !isAbsolute(value)) {
          ctx.addIssue({ code: 'custom', path: [name], message: 'must be an absolute path' });
        }
      }
      if (env.NODE_ENV === 'production') {
        ctx.addIssue({
          code: 'custom',
          path: ['ENCRYPTION_PROVIDER'],
          message:
            'openbao is for development and CI until a staging deployment and an independent review exist (docs/design/key-management.md)',
        });
      }
    }
    if (env.ENCRYPTION_PROVIDER === 'local') {
      if (keyringSources !== 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['ENCRYPTION_KEYRING_FILE'],
          message: 'set exactly one of ENCRYPTION_KEYRING_FILE or ENCRYPTION_LOCAL_KEYRING',
        });
      }
      if (env.ENCRYPTION_KEYRING_FILE !== undefined && !isAbsolute(env.ENCRYPTION_KEYRING_FILE)) {
        ctx.addIssue({
          code: 'custom',
          path: ['ENCRYPTION_KEYRING_FILE'],
          message: 'must be an absolute path',
        });
      }
      if (env.NODE_ENV === 'production' && !env.ENCRYPTION_SELF_MANAGED_ACKNOWLEDGED) {
        ctx.addIssue({
          code: 'custom',
          path: ['ENCRYPTION_SELF_MANAGED_ACKNOWLEDGED'],
          message:
            'must be true to run production on self managed keys (see docs/key-management.md); a managed KMS provider is the recommended alternative',
        });
      }
      if (env.NODE_ENV === 'production' && env.ENCRYPTION_LOCAL_KEYRING !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['ENCRYPTION_LOCAL_KEYRING'],
          message: 'is not allowed in production; mount the keyring as a read only file',
        });
      }
    }
    {
      const testMock = env.NODE_ENV === 'test' && isLocalHost(env.VERCEL_API_URL);
      if (!env.VERCEL_API_URL.startsWith('https://') && !testMock) {
        ctx.addIssue({
          code: 'custom',
          path: ['VERCEL_API_URL'],
          message: 'must be an https URL (http only for a local mock in tests)',
        });
      }
    }
    for (const issuer of env.OIDC_TRUSTED_ISSUERS) {
      let url: URL | null;
      try {
        url = new URL(issuer);
      } catch {
        url = null;
      }
      // Plain http only for a loopback test issuer, and only when NODE_ENV=test.
      const testIssuer =
        env.NODE_ENV === 'test' && url?.protocol === 'http:' && isLocalHost(issuer);
      if (!url || (url.protocol !== 'https:' && !testIssuer) || url.search || url.hash) {
        ctx.addIssue({
          code: 'custom',
          path: ['OIDC_TRUSTED_ISSUERS'],
          message: `${issuer} must be an https issuer URL without query or fragment`,
        });
      } else if (
        url.protocol === 'https:' &&
        isLocalHost(issuer) &&
        env.NODE_ENV === 'production'
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['OIDC_TRUSTED_ISSUERS'],
          message: `${issuer} must not be a local issuer in production`,
        });
      }
    }
    if (env.NODE_ENV !== 'production') {
      return;
    }
    for (const key of ['NEON_AUTH_BASE_URL', 'NEON_AUTH_JWKS_URL'] as const) {
      const value = env[key];
      if (value !== undefined && (!value.startsWith('https://') || isLocalHost(value))) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'must be a non-local https URL in production',
        });
      }
    }
    if (env.INTEGRITY_KEY_FILE === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['INTEGRITY_KEY_FILE'],
        message: 'is required in production (audit seals, idempotency and service credentials)',
      });
    }
    if (env.APP_BASE_URL !== undefined && !env.APP_BASE_URL.startsWith('https://')) {
      ctx.addIssue({
        code: 'custom',
        path: ['APP_BASE_URL'],
        message: 'must be an https origin in production',
      });
    }
    if (env.CORS_ORIGINS.some((origin) => !origin.startsWith('https://'))) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ORIGINS'],
        message: 'must only contain https origins in production',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

export interface NeonAuthSettings {
  baseUrl: string;
  jwksUrl: URL;
  issuer: string;
  audience: string;
  trustedOrigin: string;
}

/** Resolves Neon Auth verification settings, applying Neon's documented defaults. */
export function neonAuthSettings(env: Env): NeonAuthSettings {
  const origin = new URL(env.NEON_AUTH_BASE_URL).origin;
  return {
    baseUrl: env.NEON_AUTH_BASE_URL,
    jwksUrl: new URL(env.NEON_AUTH_JWKS_URL ?? `${env.NEON_AUTH_BASE_URL}/.well-known/jwks.json`),
    // Neon Auth sets `iss` to the origin of the Auth URL; never configurable.
    issuer: origin,
    audience: env.NEON_AUTH_AUDIENCE ?? origin,
    trustedOrigin: env.AUTH_TRUSTED_ORIGIN ?? env.CORS_ORIGINS[0] ?? origin,
  };
}

export class EnvValidationError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid environment configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'EnvValidationError';
  }
}

/**
 * Validates raw environment variables. Error messages reference variable names
 * only and never echo the offending values, which may be secrets.
 */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new EnvValidationError(
      result.error.issues.map((issue) => {
        const name = issue.path.join('.') || '(root)';
        const message = issue.code === 'invalid_type' ? 'is required' : issue.message;
        return `${name}: ${message}`;
      }),
    );
  }
  return result.data;
}

/** Origin of the web app (invitation links). */
export function appBaseUrl(env: Env): string {
  return env.APP_BASE_URL ?? env.CORS_ORIGINS[0] ?? 'http://localhost:3000';
}
