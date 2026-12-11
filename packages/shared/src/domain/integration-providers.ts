/**
 * What each kind of integration can actually do. Providers differ on purpose:
 * a GitHub OIDC binding holds no credential that could expire, and Docker is a
 * runtime client with no remote account at all, so neither may be shown as a
 * "connected" account with a health status it does not have.
 */

export interface ProviderCapabilities {
  /** A stored credential can be checked against the provider. */
  credentialHealthChecks: boolean;
  /** EnvVault writes values into the provider. */
  outboundSync: boolean;
  /** The provider can be read back to compare it with EnvVault. */
  reconciliation: boolean;
  /** EnvVault can remove the variables it created. */
  remoteDeletion: boolean;
  webhooks: boolean;
  environmentMapping: boolean;
  /** Values are fetched at run time instead of being copied. */
  runtimeRetrieval: boolean;
  oidcFederation: boolean;
}

export type IntegrationConnectionKind =
  /** An account reached with a stored credential. */
  | 'stored_credential'
  /** A trust rule evaluated per token; nothing stays connected between runs. */
  | 'federated_binding'
  /** Software using a machine credential; EnvVault never reaches out to it. */
  | 'runtime_client';

export interface IntegrationProviderDefinition {
  key: IntegrationProviderKey;
  label: string;
  connectionKind: IntegrationConnectionKind;
  capabilities: ProviderCapabilities;
}

export const INTEGRATION_PROVIDER_KEYS = [
  'vercel',
  'github_actions',
  'docker',
  'cloud_runtime',
] as const;
export type IntegrationProviderKey = (typeof INTEGRATION_PROVIDER_KEYS)[number];

const NONE: ProviderCapabilities = {
  credentialHealthChecks: false,
  outboundSync: false,
  reconciliation: false,
  remoteDeletion: false,
  webhooks: false,
  environmentMapping: false,
  runtimeRetrieval: false,
  oidcFederation: false,
};

export const INTEGRATION_PROVIDERS: Record<IntegrationProviderKey, IntegrationProviderDefinition> =
  {
    vercel: {
      key: 'vercel',
      label: 'Vercel',
      connectionKind: 'stored_credential',
      capabilities: {
        ...NONE,
        credentialHealthChecks: true,
        outboundSync: true,
        reconciliation: true,
        remoteDeletion: true,
        environmentMapping: true,
      },
    },
    github_actions: {
      key: 'github_actions',
      label: 'GitHub Actions',
      connectionKind: 'federated_binding',
      capabilities: { ...NONE, runtimeRetrieval: true, oidcFederation: true },
    },
    docker: {
      key: 'docker',
      label: 'Docker',
      connectionKind: 'runtime_client',
      capabilities: { ...NONE, runtimeRetrieval: true },
    },
    cloud_runtime: {
      key: 'cloud_runtime',
      label: 'Cloud runtimes',
      connectionKind: 'runtime_client',
      capabilities: { ...NONE, runtimeRetrieval: true },
    },
  };

export function providerSupports(
  provider: IntegrationProviderKey,
  capability: keyof ProviderCapabilities,
): boolean {
  return INTEGRATION_PROVIDERS[provider].capabilities[capability];
}
