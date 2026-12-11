import { AAD_DOMAINS, encodeAad } from '../aad.js';
import { GCM_NONCE_BYTES, GCM_TAG_BYTES, open, seal } from '../aes-gcm.js';
import { CryptoInputError, DecryptionError, KeyNotFoundError } from '../errors.js';
import type { DataKeyContext, KeyManagementProvider } from '../provider.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_CREDENTIAL_BYTES = 16 * 1024;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

/** What a credential for a customer's key provider is bound to. */
export interface ProviderCredentialContext {
  readonly workspaceId: string;
  readonly credentialId: string;
}

/** A sealed credential. Everything here can be stored; none of it opens without the root key. */
export interface ProviderCredentialEnvelope {
  readonly providerId: string;
  readonly keyId: string;
  readonly keyVersion: number;
  readonly wrappedKey: Buffer;
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly tag: Buffer;
}

function fields(context: ProviderCredentialContext): readonly (readonly [string, string])[] {
  for (const name of ['workspaceId', 'credentialId'] as const) {
    if (typeof context[name] !== 'string' || !UUID_PATTERN.test(context[name])) {
      throw new CryptoInputError(`Credential context field ${name} must be a lowercase UUID`);
    }
  }
  return [
    ['workspaceId', context.workspaceId],
    ['credentialId', context.credentialId],
  ];
}

const keyContext = (context: ProviderCredentialContext): DataKeyContext => ({
  purpose: 'provider-credential',
  fields: fields(context),
});
const valueAad = (context: ProviderCredentialContext) =>
  encodeAad(AAD_DOMAINS.providerCredential, fields(context));

/**
 * Seals the credential EnvVault holds for a customer's own key provider.
 *
 * It is wrapped by the platform's root provider directly, never by the
 * workspace key: that key is itself wrapped by the customer's provider, and
 * reaching the customer's provider is what the credential is for.
 */
export class ProviderCredentialCipher {
  constructor(private readonly root: KeyManagementProvider) {}

  async seal(
    credential: string,
    context: ProviderCredentialContext,
  ): Promise<ProviderCredentialEnvelope> {
    const plaintext = Buffer.from(credential, 'utf8');
    if (plaintext.length === 0 || plaintext.length > MAX_CREDENTIAL_BYTES) {
      plaintext.fill(0);
      throw new CryptoInputError('The credential is empty or too long');
    }
    const aad = valueAad(context);
    const { dataKey, wrapped } = await this.root.generateDataKey(keyContext(context));
    try {
      const sealed = dataKey.use((key) => seal(key, plaintext, aad));
      return { ...wrapped, ...sealed };
    } finally {
      dataKey.destroy();
      plaintext.fill(0);
    }
  }

  async open(
    envelope: ProviderCredentialEnvelope,
    context: ProviderCredentialContext,
  ): Promise<string> {
    if (envelope.providerId !== this.root.providerId) throw new KeyNotFoundError();
    if (envelope.nonce.length !== GCM_NONCE_BYTES || envelope.tag.length !== GCM_TAG_BYTES) {
      throw new DecryptionError();
    }
    const aad = valueAad(context);
    const dataKey = await this.root.unwrapDataKey(envelope, keyContext(context));
    let plaintext: Buffer | undefined;
    try {
      plaintext = dataKey.use((key) => open(key, envelope, aad));
      return UTF8.decode(plaintext);
    } catch (error) {
      if (error instanceof TypeError) throw new DecryptionError();
      throw error;
    } finally {
      plaintext?.fill(0);
      dataKey.destroy();
    }
  }
}
