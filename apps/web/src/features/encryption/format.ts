import type { WorkspaceEncryption, WorkspaceKeyProvider } from '@envvault/shared';
import type { StatusTone } from '@/design/tokens';

export const PROVIDER_LABELS: Record<WorkspaceKeyProvider, string> = {
  PLATFORM: 'EnvVault platform key',
  VAULT_TRANSIT: 'Your own Vault or OpenBao Transit key',
};

export const KEY_STATUS: Record<
  WorkspaceEncryption['status'],
  { label: string; tone: StatusTone }
> = {
  ACTIVE: { label: 'Active', tone: 'success' },
  UNREACHABLE: { label: 'Unreachable', tone: 'danger' },
  DENIED: { label: 'Access denied', tone: 'danger' },
};

/**
 * What to say while the provider cannot be used. It names the consequence and
 * that there is no fallback, because a person who sees reveals fail will ask
 * exactly that.
 */
export function providerBanner(
  encryption: Pick<WorkspaceEncryption, 'status' | 'provider'>,
): { title: string; body: string } | null {
  const whose =
    encryption.provider === 'PLATFORM'
      ? 'Ask the operator of this EnvVault to look at the platform key service.'
      : 'Look at your Vault or OpenBao: the address, the network path and whether it is sealed.';
  if (encryption.status === 'UNREACHABLE') {
    return {
      title: 'The key provider cannot be reached',
      body: `Values cannot be revealed, written or synchronised until it answers. EnvVault does not fall back to another key. ${whose}`,
    };
  }
  if (encryption.status === 'DENIED') {
    return {
      title: 'The key provider refuses EnvVault',
      body:
        encryption.provider === 'PLATFORM'
          ? 'Values cannot be revealed, written or synchronised while access is refused. EnvVault does not fall back to another key. Ask the operator of this EnvVault to look at the platform key policy.'
          : 'Values cannot be revealed, written or synchronised while access is refused. EnvVault does not fall back to another key. Check that the key exists, that the policy still allows encrypt and decrypt, and that the credential has not been revoked.',
    };
  }
  return null;
}

const SETTING_LABELS: Record<string, string> = {
  address: 'Address',
  mount: 'Transit mount',
  keyName: 'Key name',
  namespace: 'Namespace',
  approleMount: 'AppRole mount',
  auth: 'Sign in',
  hasCaCertificate: 'CA certificate',
};
const AUTH_LABELS: Record<string, string> = { approle: 'AppRole', token: 'Token' };

/** The readable settings as rows. Unknown keys from a newer API are shown as written. */
export function settingRows(
  settings: Record<string, string | number | boolean | null>,
): { name: string; value: string }[] {
  return Object.entries(settings).flatMap(([key, value]) => {
    if (value === null || value === '') return [];
    let text = String(value);
    if (key === 'hasCaCertificate') text = value === true ? 'Set' : 'Not set';
    if (key === 'auth') text = AUTH_LABELS[text] ?? text;
    return [{ name: SETTING_LABELS[key] ?? key, value: text }];
  });
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * What an operator runs in their own Vault or OpenBao before connecting it.
 * The key is derived, because EnvVault sends a context with every call, and the
 * policy grants encrypt and decrypt on that one key and nothing else. Null
 * until both names are ones the API would accept, so no half typed name ends up
 * in a command someone pastes.
 */
export function transitSetup(
  mount: string,
  keyName: string,
): { key: string; policy: string } | null {
  if (!SAFE_NAME.test(mount) || !SAFE_NAME.test(keyName)) return null;
  return {
    key: `bao write -f ${mount}/keys/${keyName} type=aes256-gcm96 derived=true`,
    policy: [
      `path "${mount}/encrypt/${keyName}" {`,
      '  capabilities = ["update"]',
      '}',
      `path "${mount}/decrypt/${keyName}" {`,
      '  capabilities = ["update"]',
      '}',
    ].join('\n'),
  };
}

export interface TransitForm {
  address: string;
  mount: string;
  keyName: string;
  namespace: string;
  caCertificate: string;
  method: 'approle' | 'token';
  approleMount: string;
  roleId: string;
  secretId: string;
  token: string;
}

export const EMPTY_TRANSIT_FORM: TransitForm = {
  address: '',
  mount: 'transit',
  keyName: '',
  namespace: '',
  caCertificate: '',
  method: 'approle',
  approleMount: 'approle',
  roleId: '',
  secretId: '',
  token: '',
};

/** The form as the API takes it: empty optional fields left out, one sign in method only. */
export function transitSettings(form: TransitForm): Record<string, string> {
  const settings: Record<string, string> = {
    address: form.address.trim(),
    mount: form.mount.trim(),
    keyName: form.keyName.trim(),
  };
  if (form.namespace.trim()) settings.namespace = form.namespace.trim();
  if (form.caCertificate.trim()) settings.caCertificate = form.caCertificate.trim();
  if (form.method === 'approle') {
    settings.approleMount = form.approleMount.trim();
    settings.roleId = form.roleId.trim();
    settings.secretId = form.secretId;
  } else {
    settings.token = form.token;
  }
  return settings;
}
