import { HttpStatus } from '@nestjs/common';
import {
  LIFECYCLE_ERROR_CODES,
  type ProviderConfig,
  type RotationProviderInfo,
  type ValidationStatus,
} from '@envvault/shared';
import { ApiException } from '../../common/api-exception.js';

/**
 * How a provider call ended when it did not succeed.
 * TRANSIENT: nothing happened; trying again is safe.
 * PERMANENT: the provider refused; trying again will not help.
 * UNCERTAIN: the request left, and no answer came back. The provider may have
 * acted, so nothing is repeated until its state is known.
 */
export type ProviderFailure = 'TRANSIENT' | 'PERMANENT' | 'UNCERTAIN';

/** Carries a category and a code only. Never a provider message: it could quote a credential. */
export class RotationProviderError extends Error {
  constructor(
    readonly failure: ProviderFailure,
    readonly code: string,
  ) {
    super(code);
  }
}

/** What a provider call is about. Identifiers and settings, never a credential. */
export interface ProviderContext {
  workspaceId: string;
  secretId: string;
  /** Stable for every attempt of one rotation; a provider that can deduplicate uses it. */
  rotationId: string;
  config: ProviderConfig;
}

export interface CreatedCredential {
  value: string;
  /** The provider's identifier for the new credential. */
  externalId: string | null;
  /** When the provider says it ends, if it says. Null means it did not. */
  expiresAt: Date | null;
}

export interface ValidationOutcome {
  status: ValidationStatus;
  /** Reported by the provider during the check, if at all. */
  expiresAt?: Date | null;
}

export type ExternalCredentialState = 'ACTIVE' | 'PENDING' | 'REVOKED' | 'NOT_FOUND';

/**
 * A system that can issue credentials. Methods a provider does not support
 * are never called: the engine reads `info.capabilities` first.
 *
 * An adapter talks only to the fixed address of its provider. Nothing in
 * `config` is ever used as a URL or a host.
 */
export interface RotationProvider {
  readonly info: RotationProviderInfo;
  /** A second create for the same rotation returns the first credential instead of another. */
  deduplicatesCreate(config: ProviderConfig): boolean;
  /** The previous credential keeps working after the replacement is created. */
  supportsOverlap(config: ProviderConfig): boolean;
  /** Throws ROTATION_PROVIDER_INVALID with field problems when the settings are not usable. */
  checkConfig(config: ProviderConfig): void;
  create(ctx: ProviderContext): Promise<CreatedCredential>;
  validate(
    ctx: ProviderContext,
    credential: { value: string; externalId: string | null },
  ): Promise<ValidationOutcome>;
  activate(ctx: ProviderContext, externalId: string): Promise<void>;
  revoke(ctx: ProviderContext, externalId: string): Promise<void>;
  status(ctx: ProviderContext, externalId: string): Promise<ExternalCredentialState>;
  /** The credential an earlier, interrupted create of this rotation produced, if any. */
  identify(ctx: ProviderContext): Promise<string | null>;
}

export function invalidProvider(message: string, path = 'provider'): ApiException {
  return new ApiException(
    HttpStatus.UNPROCESSABLE_ENTITY,
    LIFECYCLE_ERROR_CODES.ROTATION_PROVIDER_INVALID,
    message,
    {},
    [{ path, message }],
  );
}

export function unsupported(): never {
  throw new RotationProviderError('PERMANENT', 'PROVIDER_OPERATION_UNSUPPORTED');
}
