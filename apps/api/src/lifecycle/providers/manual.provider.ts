import type { ProviderConfig, RotationProviderInfo } from '@envvault/shared';
import {
  type CreatedCredential,
  type ExternalCredentialState,
  invalidProvider,
  type RotationProvider,
  unsupported,
  type ValidationOutcome,
} from './provider.js';

/**
 * A credential a person replaces by hand at its issuer and then stores here.
 * EnvVault cannot create, check or revoke it, and says so: validation is
 * always UNVERIFIABLE and the old credential is the person's to retire.
 */
export class ManualProvider implements RotationProvider {
  deduplicatesCreate(): boolean {
    return false;
  }

  supportsOverlap(): boolean {
    return true;
  }

  readonly info: RotationProviderInfo = {
    key: 'manual',
    name: 'Manual',
    description:
      'A person creates the replacement at the issuer and supplies it. EnvVault stores and distributes it, and cannot check or revoke anything at the issuer.',
    available: true,
    unavailableReason: null,
    capabilities: {
      create: false,
      validate: false,
      activate: false,
      revoke: false,
      status: false,
      identify: false,
      overlap: true,
      recover: false,
      reportsExpiry: false,
    },
    settings: [],
  };

  checkConfig(config: ProviderConfig): void {
    if (Object.keys(config).length > 0) {
      throw invalidProvider('A manual credential takes no provider settings', 'providerConfig');
    }
  }

  create(): Promise<CreatedCredential> {
    return unsupported();
  }

  validate(): Promise<ValidationOutcome> {
    return Promise.resolve({ status: 'UNVERIFIABLE' });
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
    return Promise.resolve(null);
  }
}
