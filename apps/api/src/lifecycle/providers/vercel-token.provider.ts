import type { RotationProviderInfo } from '@envvault/shared';
import {
  type CreatedCredential,
  type ExternalCredentialState,
  invalidProvider,
  type RotationProvider,
  unsupported,
  type ValidationOutcome,
} from './provider.js';

/**
 * Not implemented. Listed so the provider list shows what a real adapter
 * needs, and refused wherever a policy or a rotation names it.
 *
 * It contains no request to Vercel on purpose. Before one is written, the
 * token endpoints, their scopes and whether two tokens can be valid together
 * have to be confirmed against Vercel's published API reference, and a person
 * has to authorize EnvVault to manage tokens on a real account. See
 * docs/security/credential-rotation.md.
 */
export class VercelTokenProvider implements RotationProvider {
  deduplicatesCreate(): boolean {
    return false;
  }

  supportsOverlap(): boolean {
    return false;
  }

  readonly info: RotationProviderInfo = {
    key: 'vercel_token',
    name: 'Vercel access token (not implemented)',
    description:
      'Placeholder for rotating a Vercel access token. It performs no request and cannot be selected.',
    available: false,
    unavailableReason:
      'This adapter is a scaffold. Its API behaviour has not been verified against Vercel documentation and no account was authorized for it.',
    capabilities: {
      create: false,
      validate: false,
      activate: false,
      revoke: false,
      status: false,
      identify: false,
      overlap: false,
      recover: false,
      reportsExpiry: false,
    },
    settings: [],
  };

  checkConfig(): void {
    throw invalidProvider(this.info.unavailableReason ?? 'This provider is not available');
  }

  create(): Promise<CreatedCredential> {
    return unsupported();
  }

  validate(): Promise<ValidationOutcome> {
    return unsupported();
  }

  activate(): Promise<void> {
    return unsupported();
  }

  revoke(): Promise<void> {
    return unsupported();
  }

  status(): Promise<ExternalCredentialState> {
    return unsupported();
  }

  identify(): Promise<string | null> {
    return unsupported();
  }
}
