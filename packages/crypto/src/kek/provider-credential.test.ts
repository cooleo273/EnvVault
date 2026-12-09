import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CryptoInputError, DecryptionError, KeyNotFoundError } from '../errors.js';
import { generateKeyring } from '../local/keyring.js';
import { LocalKeyProvider } from '../local/local-provider.js';
import { ProviderCredentialCipher } from './provider-credential.js';

// Synthetic: stands in for a customer's AppRole secret id.
const CREDENTIAL = JSON.stringify({
  roleId: 'synthetic-role',
  secretId: 'synthetic-secret-id-8a41',
});

const root = () => new LocalKeyProvider(generateKeyring(), { nodeEnv: 'test' });
const context = () => ({ workspaceId: randomUUID(), credentialId: randomUUID() });

describe('ProviderCredentialCipher', () => {
  it('opens what it sealed, and stores nothing readable', async () => {
    const cipher = new ProviderCredentialCipher(root());
    const bound = context();
    const envelope = await cipher.seal(CREDENTIAL, bound);
    expect(await cipher.open(envelope, bound)).toBe(CREDENTIAL);
    const stored = Buffer.concat([
      envelope.wrappedKey,
      envelope.nonce,
      envelope.ciphertext,
      envelope.tag,
    ]);
    expect(stored.includes(Buffer.from('synthetic-secret-id-8a41'))).toBe(false);
    expect(envelope).toMatchObject({ providerId: 'local' });
  });

  it('does not open for another workspace or another credential', async () => {
    const cipher = new ProviderCredentialCipher(root());
    const bound = context();
    const envelope = await cipher.seal(CREDENTIAL, bound);
    for (const other of [
      { ...bound, workspaceId: randomUUID() },
      { ...bound, credentialId: randomUUID() },
    ]) {
      await expect(cipher.open(envelope, other)).rejects.toBeInstanceOf(DecryptionError);
    }
  });

  it('does not open under another root key, or when a byte changed', async () => {
    const bound = context();
    const envelope = await new ProviderCredentialCipher(root()).seal(CREDENTIAL, bound);
    await expect(new ProviderCredentialCipher(root()).open(envelope, bound)).rejects.toThrow();
    const cipher = new ProviderCredentialCipher(root());
    const own = await cipher.seal(CREDENTIAL, bound);
    const flipped = Buffer.from(own.ciphertext);
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    await expect(cipher.open({ ...own, ciphertext: flipped }, bound)).rejects.toBeInstanceOf(
      DecryptionError,
    );
    await expect(cipher.open({ ...own, providerId: 'elsewhere' }, bound)).rejects.toBeInstanceOf(
      KeyNotFoundError,
    );
  });

  it('is a different thing from a workspace key, even under the same root', async () => {
    const provider = root();
    const bound = context();
    const envelope = await new ProviderCredentialCipher(provider).seal(CREDENTIAL, bound);
    // The wrapped data key was bound to its purpose; presented as another, it does not open.
    await expect(
      provider.unwrapDataKey(envelope, {
        purpose: 'workspace-kek',
        fields: [
          ['workspaceId', bound.workspaceId],
          ['credentialId', bound.credentialId],
        ],
      }),
    ).rejects.toBeInstanceOf(DecryptionError);
  });

  it('refuses an empty or oversized credential and ids that are not canonical', async () => {
    const cipher = new ProviderCredentialCipher(root());
    await expect(cipher.seal('', context())).rejects.toBeInstanceOf(CryptoInputError);
    await expect(cipher.seal('x'.repeat(20_000), context())).rejects.toBeInstanceOf(
      CryptoInputError,
    );
    await expect(
      cipher.seal(CREDENTIAL, { workspaceId: 'W', credentialId: randomUUID() }),
    ).rejects.toBeInstanceOf(CryptoInputError);
  });
});
