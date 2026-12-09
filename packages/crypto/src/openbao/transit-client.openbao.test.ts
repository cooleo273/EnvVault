import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DecryptionError, KeyAccessDeniedError, KeyConfigurationError } from '../errors.js';
import { encodeProviderContext, workspaceKekContext } from '../kek/context.js';
import { type DevOpenBao, startDevOpenBao } from './dev-server.js';
import { TransitClient, transitKeyVersion } from './transit-client.js';

/**
 * Runs against a real OpenBao binary (`node scripts/fetch-openbao.mjs` prints
 * the path of the pinned release). The rest of the key hierarchy rests on what
 * this file proves: a derived Transit key accepts the context EnvVault sends
 * and refuses any other.
 */
const binary = process.env.INTEGRATION_TEST_OPENBAO_BIN;
const KEY = 'envvault-test';

describe.skipIf(!binary)('Transit with a real OpenBao', () => {
  let bao: DevOpenBao;
  let client: TransitClient;
  const reference = { workspaceId: randomUUID(), keyId: randomUUID(), keyVersion: 1 };
  const context = encodeProviderContext(workspaceKekContext(reference));
  const kek = randomBytes(32);

  const clientFor = (token: string, keyName = KEY) =>
    new TransitClient({
      address: bao.address,
      mount: 'transit',
      keyName,
      token: () => Promise.resolve(token),
    });

  beforeAll(async () => {
    bao = await startDevOpenBao(binary ?? '');
    expect((await bao.api('POST', 'sys/mounts/transit', { type: 'transit' })).status).toBe(204);
    const created = await bao.api('POST', `transit/keys/${KEY}`, {
      type: 'aes256-gcm96',
      derived: true,
      exportable: false,
      allow_plaintext_backup: false,
    });
    expect(created.status).toBeLessThan(300);
    client = clientFor(bao.rootToken);
  }, 30_000);

  afterAll(async () => {
    await bao.stop();
  });

  it('accepts the workspace key context and returns the same bytes', async () => {
    // Nothing documents a size limit for the derivation context; this is ours.
    expect(context.length).toBeLessThan(300);
    const wrapped = await client.encrypt(kek, context);
    expect(wrapped.ciphertext).toMatch(/^vault:v1:/);
    expect(wrapped.keyVersion).toBe(1);
    expect(wrapped.ciphertext).not.toContain(kek.toString('base64'));
    expect((await client.decrypt(wrapped.ciphertext, context)).equals(kek)).toBe(true);
  });

  it.each([
    ['another workspace', { ...reference, workspaceId: randomUUID() }],
    ['another key row', { ...reference, keyId: randomUUID() }],
    ['another key version', { ...reference, keyVersion: 2 }],
  ])('refuses to unwrap for %s', async (_label, other) => {
    const wrapped = await client.encrypt(kek, context);
    const wrong = encodeProviderContext(workspaceKekContext(other));
    await expect(client.decrypt(wrapped.ciphertext, wrong)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('refuses a ciphertext that was altered', async () => {
    const { ciphertext } = await client.encrypt(kek, context);
    const flipped =
      ciphertext.slice(0, -6) + (ciphertext.at(-6) === 'A' ? 'B' : 'A') + ciphertext.slice(-5);
    await expect(client.decrypt(flipped, context)).rejects.toBeInstanceOf(DecryptionError);
  });

  it('cannot be used without a context: the engine itself requires one', async () => {
    const plaintext = kek.toString('base64');
    const direct = await bao.api('POST', `transit/encrypt/${KEY}`, { plaintext });
    expect(direct.status).toBe(400);
    const { ciphertext } = await client.encrypt(kek, context);
    expect((await bao.api('POST', `transit/decrypt/${KEY}`, { ciphertext })).status).toBe(400);
  });

  it('keeps old wrappings readable after a rotation and wraps with the new version', async () => {
    const before = await client.encrypt(kek, context);
    expect((await bao.api('POST', `transit/keys/${KEY}/rotate`)).status).toBeLessThan(300);
    const after = await client.encrypt(kek, context);
    expect(after.keyVersion).toBe(before.keyVersion + 1);
    expect(transitKeyVersion(after.ciphertext)).toBe(after.keyVersion);
    expect((await client.decrypt(before.ciphertext, context)).equals(kek)).toBe(true);
    expect((await client.decrypt(after.ciphertext, context)).equals(kek)).toBe(true);
  });

  it('never gives the key away', async () => {
    const exported = await bao.api('GET', `transit/export/encryption-key/${KEY}`);
    expect(exported.status).toBeGreaterThanOrEqual(400);
    const backup = await bao.api('GET', `transit/backup/${KEY}`);
    expect(backup.status).toBeGreaterThanOrEqual(400);
  });

  it('reports a refused token and a missing key as access denied', async () => {
    await expect(clientFor('not-a-token').encrypt(kek, context)).rejects.toBeInstanceOf(
      KeyAccessDeniedError,
    );
    const missing = clientFor(bao.rootToken, 'no-such-key');
    const { ciphertext } = await client.encrypt(kek, context);
    await expect(missing.decrypt(ciphertext, context)).rejects.toSatisfy(
      (error) => error instanceof KeyAccessDeniedError || error instanceof DecryptionError,
    );
  });

  it('lets a policy limited to encrypt and decrypt do nothing else', async () => {
    const policy = ['encrypt', 'decrypt']
      .map((op) => `path "transit/${op}/${KEY}" { capabilities = ["update"] }`)
      .join('\n');
    expect((await bao.api('PUT', 'sys/policies/acl/envvault-api', { policy })).status).toBe(204);
    const issued = await bao.api('POST', 'auth/token/create', {
      policies: ['envvault-api'],
      no_default_policy: true,
      ttl: '5m',
    });
    const token = (issued.data as { auth: { client_token: string } }).auth.client_token;
    const limited = clientFor(token);
    const wrapped = await limited.encrypt(kek, context);
    expect((await limited.decrypt(wrapped.ciphertext, context)).equals(kek)).toBe(true);

    const as = (method: string, path: string) =>
      fetch(`${bao.address}/v1/${path}`, { method, headers: { 'x-vault-token': token } });
    for (const [method, path] of [
      ['GET', `transit/keys/${KEY}`],
      ['POST', `transit/keys/${KEY}/rotate`],
      ['DELETE', `transit/keys/${KEY}`],
      ['GET', `transit/export/encryption-key/${KEY}`],
      ['POST', `transit/keys/${KEY}/config`],
    ] as const) {
      expect((await as(method, path)).status, `${method} ${path}`).toBe(403);
    }
  });

  it('refuses a provider answer that is not a Transit ciphertext', () => {
    for (const value of [
      '',
      'v1:abc',
      'vault:v0:abc',
      'vault:v1:',
      'bao:v1:abcd',
      'vault:v1:a b',
    ]) {
      expect(() => transitKeyVersion(value)).toThrow(KeyConfigurationError);
    }
  });
});
