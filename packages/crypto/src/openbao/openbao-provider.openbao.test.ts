import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CryptoInputError,
  DecryptionError,
  KeyAccessDeniedError,
  KeyConfigurationError,
  KeyNotFoundError,
  KeyProviderUnavailableError,
} from '../errors.js';
import { workspaceKekContext } from '../kek/context.js';
import { AppRoleTokenSource } from './approle.js';
import { type DevOpenBao, startDevOpenBao } from './dev-server.js';
import { OpenBaoTransitProvider } from './openbao-provider.js';

const binary = process.env.INTEGRATION_TEST_OPENBAO_BIN;
const KEY = 'envvault-platform';

describe.skipIf(!binary)('OpenBao provider with a real OpenBao', () => {
  let bao: DevOpenBao;
  let roleId: string;
  let secretId: string;
  let source: AppRoleTokenSource;
  let provider: OpenBaoTransitProvider;
  // Moves the token source's clock, to age a token without waiting.
  let skew = 0;
  const context = workspaceKekContext({
    workspaceId: randomUUID(),
    keyId: randomUUID(),
    keyVersion: 1,
  });

  const data = (response: { data: unknown }) =>
    (response.data as { data: Record<string, string> }).data;

  beforeAll(async () => {
    bao = await startDevOpenBao(binary ?? '');
    await bao.api('POST', 'sys/mounts/transit', { type: 'transit' });
    await bao.api('POST', `transit/keys/${KEY}`, { type: 'aes256-gcm96', derived: true });
    const policy = ['encrypt', 'decrypt']
      .map((op) => `path "transit/${op}/${KEY}" { capabilities = ["update"] }`)
      .join('\n');
    await bao.api('PUT', 'sys/policies/acl/envvault-api', { policy });
    expect((await bao.api('POST', 'sys/auth/approle', { type: 'approle' })).status).toBe(204);
    await bao.api('POST', 'auth/approle/role/envvault-api', {
      token_policies: ['envvault-api'],
      token_no_default_policy: true,
      token_ttl: '10m',
    });
    roleId = data(await bao.api('GET', 'auth/approle/role/envvault-api/role-id')).role_id ?? '';
    secretId =
      data(await bao.api('POST', 'auth/approle/role/envvault-api/secret-id')).secret_id ?? '';
    source = new AppRoleTokenSource({
      address: bao.address,
      roleId,
      secretId: () => Promise.resolve(secretId),
      now: () => Date.now() + skew,
    });
    provider = new OpenBaoTransitProvider({
      address: bao.address,
      mount: 'transit',
      keyName: KEY,
      token: source.token,
      onTokenRefused: () => source.forget(),
    });
  }, 30_000);

  afterAll(async () => {
    await bao.stop();
  });

  it('signs in with AppRole and passes its self test', async () => {
    expect(await provider.validateKeyConfiguration()).toEqual({
      providerId: 'openbao',
      active: { keyId: `transit/${KEY}`, keyVersion: 1 },
      usableVersions: 1,
    });
    expect(await provider.getActiveKeyVersion()).toEqual({
      keyId: `transit/${KEY}`,
      keyVersion: 1,
    });
  });

  it('wraps a workspace key and returns the same key for the same context only', async () => {
    const { dataKey, wrapped } = await provider.generateDataKey(context);
    expect(wrapped).toMatchObject({
      providerId: 'openbao',
      keyId: `transit/${KEY}`,
      keyVersion: 1,
    });
    expect(wrapped.wrappedKey.toString('utf8')).toMatch(/^vault:v1:/);
    const opened = await provider.unwrapDataKey(wrapped, context);
    expect(opened.use((a) => dataKey.use((b) => a.equals(b)))).toBe(true);

    const elsewhere = workspaceKekContext({
      workspaceId: randomUUID(),
      keyId: randomUUID(),
      keyVersion: 1,
    });
    await expect(provider.unwrapDataKey(wrapped, elsewhere)).rejects.toBeInstanceOf(
      DecryptionError,
    );
    dataKey.destroy();
    opened.destroy();
  });

  it('refuses a wrapping whose recorded version, key or provider does not match', async () => {
    const { dataKey, wrapped } = await provider.generateDataKey(context);
    dataKey.destroy();
    await expect(
      provider.unwrapDataKey({ ...wrapped, keyVersion: 2 }, context),
    ).rejects.toBeInstanceOf(DecryptionError);
    await expect(
      provider.unwrapDataKey({ ...wrapped, keyId: 'transit/other' }, context),
    ).rejects.toBeInstanceOf(KeyNotFoundError);
    await expect(
      provider.unwrapDataKey({ ...wrapped, providerId: 'local' }, context),
    ).rejects.toBeInstanceOf(KeyNotFoundError);
  });

  it('wraps workspace keys only, and is never rotated from here', async () => {
    const secretValue = { purpose: 'secret-value' as const, fields: context.fields };
    await expect(provider.generateDataKey(secretValue)).rejects.toBeInstanceOf(CryptoInputError);
    await expect(provider.rotateWrappingKey()).rejects.toBeInstanceOf(KeyConfigurationError);
    expect(await provider.listKeyMetadata()).toEqual([]);
  });

  it('follows a rotation done by an operator', async () => {
    const before = await provider.generateDataKey(context);
    await bao.api('POST', `transit/keys/${KEY}/rotate`);
    const after = await provider.generateDataKey(context);
    expect(after.wrapped.keyVersion).toBe(before.wrapped.keyVersion + 1);
    expect((await provider.getActiveKeyVersion()).keyVersion).toBe(after.wrapped.keyVersion);
    const old = await provider.unwrapDataKey(before.wrapped, context);
    expect(old.use((a) => before.dataKey.use((b) => a.equals(b)))).toBe(true);
    for (const key of [before.dataKey, after.dataKey, old]) key.destroy();
  });

  it('does not sign in again for a token that was refused moments after it was issued', async () => {
    source.forget();
    skew += 31_000;
    source.forget();
    const token = await source.token();
    expect((await bao.api('POST', 'auth/token/revoke', { token })).status).toBe(204);
    await expect(provider.generateDataKey(context)).rejects.toBeInstanceOf(KeyAccessDeniedError);
    expect(await source.token()).toBe(token);
  });

  it('signs in again when its token was revoked', async () => {
    const token = await source.token();
    skew += 31_000;
    // The limited token may not revoke itself; an operator does it.
    expect((await bao.api('POST', 'auth/token/revoke', { token })).status).toBe(204);
    const { dataKey, wrapped } = await provider.generateDataKey(context);
    expect(await source.token()).not.toBe(token);
    (await provider.unwrapDataKey(wrapped, context)).destroy();
    dataKey.destroy();
  });

  it('fails closed while sealed and works again once unsealed', async () => {
    const { dataKey, wrapped } = await provider.generateDataKey(context);
    dataKey.destroy();
    // Sealing is what a restart does to an instance that keeps data.
    expect((await bao.api('PUT', 'sys/seal')).status).toBe(204);
    await expect(provider.unwrapDataKey(wrapped, context)).rejects.toBeInstanceOf(
      KeyProviderUnavailableError,
    );
    await expect(provider.generateDataKey(context)).rejects.toBeInstanceOf(
      KeyProviderUnavailableError,
    );

    expect((await bao.api('PUT', 'sys/unseal', { key: bao.unsealKey })).status).toBe(200);
    (await provider.unwrapDataKey(wrapped, context)).destroy();
  });

  it('reports a rejected secret id as access denied, and does not ask again at once', async () => {
    let asked = 0;
    const clock = { now: 0 };
    const denied = new AppRoleTokenSource({
      address: bao.address,
      roleId,
      secretId: () => {
        asked += 1;
        return Promise.resolve('not-the-secret-id');
      },
      now: () => clock.now,
    });
    for (let i = 0; i < 5; i += 1) {
      await expect(denied.token()).rejects.toBeInstanceOf(KeyAccessDeniedError);
    }
    expect(asked).toBe(1);
    clock.now += 5_001;
    await expect(denied.token()).rejects.toBeInstanceOf(KeyAccessDeniedError);
    expect(asked).toBe(2);
  });
});
