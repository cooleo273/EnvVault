import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type DevOpenBao,
  generateKeyring,
  startDevOpenBao,
  writeKeyringFile,
} from '@envvault/crypto';
import { truncateAllTables } from '@envvault/database/testing';
import {
  keyProviderCheckSchema,
  revealedSecretSchema,
  type WorkspaceChangeRequest,
  workspaceChangeRequestSchema,
  workspaceEncryptionSchema,
  workspaceKeyProviderOptionsSchema,
} from '@envvault/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CollaborationWorkerService } from '../src/collaboration/collaboration-worker.service.js';
import { type Env, parseEnv } from '../src/config/env.js';
import { loadEncryption } from '../src/encryption/encryption.config.js';
import { KeyManagementService } from '../src/encryption/key-management.service.js';
import { WorkspaceRootsService } from '../src/keys/workspace-roots.service.js';
import { runOps } from '../src/ops/cli.js';
import { OpsContext } from '../src/ops/context.js';
import { Harness, type TestUser } from './support/harness.js';
import { client } from './support/secrets-world.js';

// Synthetic values only.
const VALUE = 'synthetic-customer-key-value-2b8e41';
const PLATFORM_KEY = 'envvault-platform';
const CUSTOMER_KEY = 'customer-envvault';
const HOUR = 3_600_000;
const binary = process.env.INTEGRATION_TEST_OPENBAO_BIN;

const policyFor = (key: string) =>
  ['encrypt', 'decrypt']
    .map((op) => `path "transit/${op}/${key}" { capabilities = ["update"] }`)
    .join('\n');
const DENY = 'path "transit/*" { capabilities = ["deny"] }';
const field = (response: { data: unknown }, name: string) =>
  (response.data as { data: Record<string, string> }).data[name] ?? '';

/** Mounts Transit with one derived key and an AppRole limited to it. */
async function prepare(bao: DevOpenBao, key: string) {
  await bao.api('POST', 'sys/mounts/transit', { type: 'transit' });
  await bao.api('POST', `transit/keys/${key}`, { type: 'aes256-gcm96', derived: true });
  await bao.api('PUT', 'sys/policies/acl/envvault', { policy: policyFor(key) });
  await bao.api('POST', 'sys/auth/approle', { type: 'approle' });
  await bao.api('POST', 'auth/approle/role/envvault', {
    token_policies: ['envvault'],
    token_no_default_policy: true,
  });
  return {
    roleId: field(await bao.api('GET', 'auth/approle/role/envvault/role-id'), 'role_id'),
    secretId: field(await bao.api('POST', 'auth/approle/role/envvault/secret-id'), 'secret_id'),
  };
}

describe.skipIf(!binary)('a workspace on its own Transit key', () => {
  let platform: DevOpenBao;
  let customer: DevOpenBao;
  let customerLogin: { roleId: string; secretId: string };
  let h: Harness;
  let api: ReturnType<typeof client>;
  let worker: CollaborationWorkerService;
  let keys: KeyManagementService;
  let roots: WorkspaceRootsService;
  let directory: string;
  let env: Env;
  const answered: string[] = [];

  beforeAll(async () => {
    platform = await startDevOpenBao(binary ?? '');
    // The customer's instance serves TLS with a certificate authority of its own.
    customer = await startDevOpenBao(binary ?? '', { tls: true });
    const platformLogin = await prepare(platform, PLATFORM_KEY);
    customerLogin = await prepare(customer, CUSTOMER_KEY);
    directory = mkdtempSync(join(tmpdir(), 'envvault-byok-'));
    writeFileSync(join(directory, 'secret-id'), platformLogin.secretId, { mode: 0o600 });
    await writeKeyringFile(join(directory, 'keyring.json'), generateKeyring());
    const config = {
      ENCRYPTION_PROVIDER: 'openbao',
      OPENBAO_ADDR: platform.address,
      OPENBAO_TRANSIT_KEY: PLATFORM_KEY,
      OPENBAO_ROLE_ID: platformLogin.roleId,
      OPENBAO_SECRET_ID_FILE: join(directory, 'secret-id'),
      ENCRYPTION_KEK_CACHE_TTL_SECONDS: '30',
      BYOK_VAULT_ENABLED: 'true',
      // The test instance listens on loopback, which is refused unless listed.
      BYOK_VAULT_ALLOWED_HOSTS: '127.0.0.1',
      STEP_UP_RATE_LIMIT: '100',
    };
    env = parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: process.env.TEST_DATABASE_URL,
      CORS_ORIGINS: 'http://localhost:3000',
      NEON_AUTH_BASE_URL: 'https://ep-example.neonauth.us-east-1.aws.neon.tech/neondb/auth',
      ...config,
    });
    h = await Harness.start(config, { encryption: await loadEncryption(env) });
    api = client(h);
    worker = h.app.get(CollaborationWorkerService);
    keys = h.app.get(KeyManagementService);
    roots = h.app.get(WorkspaceRootsService);
  }, 120_000);

  afterAll(async () => {
    await h.stop();
    await platform.stop();
    await customer.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await truncateAllTables(h.db);
    keys.forgetWorkspaceKeys();
    await customer.api('PUT', 'sys/policies/acl/envvault', { policy: policyFor(CUSTOMER_KEY) });
  });

  const settings = (extra: object = {}) => ({
    address: customer.address,
    keyName: CUSTOMER_KEY,
    caCertificate: customer.caCertificate,
    roleId: customerLogin.roleId,
    secretId: customerLogin.secretId,
    ...extra,
  });

  /** A workspace with two owners, so a key change can be approved, and one secret. */
  async function world(label: string) {
    const w = await api.world(label);
    const second = h.newUser(`${label}-second`);
    const membershipId = await api.join(w.owner, w.ws, second);
    const owner = await h.db.role.findFirstOrThrow({ where: { workspaceId: w.ws, key: 'owner' } });
    await h.db.workspaceMembership.update({
      where: { id: membershipId },
      data: { roleId: owner.id },
    });
    const secret = await api.createSecret(w.owner, w.secrets(w.dev), {
      key: 'API_TOKEN',
      value: VALUE,
    });
    return {
      ...w,
      second,
      secretId: secret.id,
      encryption: `/workspaces/${w.ws}/encryption`,
      requests: `/workspaces/${w.ws}/change-requests`,
    };
  }
  type World = Awaited<ReturnType<typeof world>>;

  async function send(user: TestUser, method: 'get' | 'post', path: string, body?: object) {
    const response = await api.call(user, method, path, body);
    answered.push(JSON.stringify(response.body));
    return response;
  }
  const reveal = (w: World, user: TestUser = w.owner) =>
    send(user, 'post', `${w.secrets(w.dev)}/${w.secretId}/reveal`);
  const status = (w: World) =>
    api.ok(api.call(w.owner, 'get', w.encryption), 200, workspaceEncryptionSchema);

  /** Proposes, has the second owner approve, and lets the worker carry it out. */
  async function change(w: World, body: object): Promise<WorkspaceChangeRequest> {
    await api.stepUp(w.owner);
    const request = await api.ok(
      send(w.owner, 'post', w.requests, body),
      201,
      workspaceChangeRequestSchema,
    );
    await api.ok(
      send(w.second, 'post', `${w.requests}/${request.id}/approve`, {
        revision: request.revision,
        proposalDigest: request.proposalDigest,
      }),
      200,
    );
    await worker.sweep(new Date());
    return api.ok(
      send(w.owner, 'get', `${w.requests}/${request.id}`),
      200,
      workspaceChangeRequestSchema,
    );
  }
  const toCustomer = (w: World) =>
    change(w, { provider: 'VAULT_TRANSIT', settings: settings(), reason: 'Use our own key' });

  const sealedBytes = async (w: World) => {
    const version = await h.db.secretVersion.findFirstOrThrow({ where: { secretId: w.secretId } });
    return Buffer.concat([version.iv, version.authTag, version.ciphertext]).toString('hex');
  };

  it('offers the customer key only where it is turned on, and starts on the platform key', async () => {
    const w = await world('byok-start');
    const options = await api.ok(
      api.call(w.owner, 'get', `${w.encryption}/providers`),
      200,
      workspaceKeyProviderOptionsSchema,
    );
    expect(options.items.map((o) => [o.provider, o.available, o.current])).toEqual([
      ['PLATFORM', true, true],
      ['VAULT_TRANSIT', true, false],
    ]);
    expect(await status(w)).toMatchObject({
      mode: 'workspace_keys',
      provider: 'PLATFORM',
      keyVersions: 1,
      activeKeyVersion: 1,
      envelopesToRewrap: 0,
      openChangeRequestId: null,
      can: { manage: true },
    });
  });

  it('tries a provider without saving anything, and answers with a category only', async () => {
    const w = await world('byok-check');
    const check = async (body: object) => {
      await api.stepUp(w.owner);
      return api.ok(
        send(w.owner, 'post', `${w.encryption}/check`, {
          provider: 'VAULT_TRANSIT',
          settings: body,
        }),
        200,
        keyProviderCheckSchema,
      );
    };
    expect(await check(settings())).toMatchObject({ ok: true, reason: null });
    expect(await check(settings({ secretId: 'synthetic-wrong-secret-id' }))).toMatchObject({
      ok: false,
      reason: 'ACCESS_DENIED',
    });
    // Without the customer's CA its certificate is unknown: the process wide store is not used.
    const { caCertificate: _omitted, ...withoutCa } = settings();
    expect(await check(withoutCa)).toMatchObject({ ok: false, reason: 'UNREACHABLE' });
    expect(await check(settings({ keyName: 'no-such-key' }))).toMatchObject({ ok: false });
    // An address on a private network that the operator did not list.
    expect(await check(settings({ address: 'https://10.0.0.5:8200' }))).toMatchObject({
      ok: false,
      reason: 'SETTINGS',
    });
    expect(await check(settings({ address: 'https://169.254.169.254' }))).toMatchObject({
      ok: false,
      reason: 'SETTINGS',
    });
    for (const bad of [
      settings({ address: customer.address.replace('https', 'http') }),
      settings({ address: `${customer.address}/?next=1` }),
      settings({ token: 'synthetic-token' }),
      settings({ caCertificate: 'not a certificate' }),
      settings({ mount: '../sys' }),
    ]) {
      await api.stepUp(w.owner);
      const refused = await send(w.owner, 'post', `${w.encryption}/check`, {
        provider: 'VAULT_TRANSIT',
        settings: bad,
      });
      expect(refused.status).toBe(400);
    }
    expect(await h.db.workspaceKeyCredential.count()).toBe(0);
    expect(await h.db.workspaceKeyConfig.count()).toBe(0);
    // Only people who may change the key may probe a provider with it.
    expect(
      (
        await send(w.second, 'post', `${w.encryption}/check`, {
          provider: 'VAULT_TRANSIT',
          settings: settings(),
        })
      ).status,
    ).toBe(403);
  });

  it('moves a workspace to its own key without touching a ciphertext', async () => {
    const w = await world('byok-move');
    const before = await sealedBytes(w);
    const applied = await toCustomer(w);
    expect(applied).toMatchObject({
      status: 'APPLIED',
      keyChange: {
        provider: 'VAULT_TRANSIT',
        settings: { address: customer.address, keyName: CUSTOMER_KEY, auth: 'approle' },
      },
    });
    expect(JSON.stringify(applied)).not.toContain(customerLogin.secretId);

    const rows = await h.db.encryptionKey.findMany({
      where: { workspaceId: w.ws, kmsProvider: 'kek' },
      orderBy: { keyVersion: 'asc' },
    });
    // The existing version got a second wrapping; a new version exists only under the customer's key.
    expect(rows.map((r) => [r.keyVersion, r.rootProvider, r.previousRootProvider])).toEqual([
      [1, 'vault_transit', 'openbao'],
      [2, 'vault_transit', null],
    ]);
    // The same pass that carried the change out already moved the data key onto the new version.
    expect(await status(w)).toMatchObject({
      provider: 'VAULT_TRANSIT',
      status: 'ACTIVE',
      keyVersions: 2,
      activeKeyVersion: 2,
      envelopesToRewrap: 0,
    });
    const version1 = await h.db.secretVersion.findFirstOrThrow({ where: { secretId: w.secretId } });
    expect(version1.encryptionKeyId).toBe(rows[1]?.id);
    expect(await sealedBytes(w)).toBe(before);
    keys.forgetWorkspaceKeys();
    expect((await api.ok(reveal(w), 200, revealedSecretSchema)).value).toBe(VALUE);

    // New values are written under the customer's key too.
    const added = await api.createSecret(w.owner, w.secrets(w.dev), { key: 'ADDED', value: VALUE });
    const version = await h.db.secretVersion.findFirstOrThrow({ where: { secretId: added.id } });
    expect(version.encryptionKeyId).toBe(rows[1]?.id);

    const credential = await h.db.workspaceKeyCredential.findFirstOrThrow();
    expect(credential.rootProvider).toBe('openbao');
    const stored = Buffer.concat([credential.ciphertext, credential.wrappedKey]).toString('latin1');
    expect(stored).not.toContain(customerLogin.secretId);
  });

  it('cannot read the workspace once the customer takes access away, and nobody else is affected', async () => {
    const w = await world('byok-revoke');
    const other = await world('byok-neighbour');
    await toCustomer(w);
    await worker.sweep(new Date());
    expect((await reveal(w)).status).toBe(200);

    await customer.api('PUT', 'sys/policies/acl/envvault', { policy: DENY });
    // Until the cached key expires it still reads: that period is the revocation delay.
    expect((await reveal(w)).status).toBe(200);
    keys.forgetWorkspaceKeys();
    const refused = await reveal(w);
    expect(refused.status).toBe(503);
    expect(refused.body).toMatchObject({ error: { code: 'KEY_ACCESS_DENIED' } });
    expect(await status(w)).toMatchObject({ status: 'DENIED', lastErrorCode: 'KEY_ACCESS_DENIED' });
    expect(await status(other)).toMatchObject({ status: 'ACTIVE' });
    const write = await send(w.owner, 'post', w.secrets(w.dev), { key: 'OTHER', value: VALUE });
    expect(write.body).toMatchObject({ error: { code: 'KEY_ACCESS_DENIED' } });
    // The platform key is not a way around the customer's decision.
    expect(await h.db.secret.count({ where: { key: 'OTHER' } })).toBe(0);
    expect((await reveal(other)).status).toBe(200);

    await customer.api('PUT', 'sys/policies/acl/envvault', { policy: policyFor(CUSTOMER_KEY) });
    keys.forgetWorkspaceKeys();
    expect((await reveal(w)).status).toBe(200);
    expect(await status(w)).toMatchObject({ status: 'ACTIVE', lastErrorCode: null });
  });

  it('fails closed while the customer instance is sealed', async () => {
    const w = await world('byok-sealed');
    await toCustomer(w);
    await customer.api('PUT', 'sys/seal');
    try {
      roots.forget(w.ws);
      const refused = await reveal(w);
      expect(refused.status).toBe(503);
      expect(refused.body).toMatchObject({ error: { code: 'KEY_PROVIDER_UNAVAILABLE' } });
      expect(await status(w)).toMatchObject({
        status: 'UNREACHABLE',
        lastErrorCode: 'KEY_PROVIDER_UNAVAILABLE',
      });
    } finally {
      await customer.api('PUT', 'sys/unseal', { key: customer.unsealKey });
    }
    // A failed sign in is not repeated for a few seconds; a fresh provider has no such memory.
    roots.forget(w.ws);
    expect((await reveal(w)).status).toBe(200);
    expect(await status(w)).toMatchObject({ status: 'ACTIVE', lastErrorCode: null });
  });

  it('removes the old wrappings only after the grace period and the rewrap', async () => {
    const w = await world('byok-grace');
    await toCustomer(w);
    await worker.sweep(new Date());
    const kept = async () =>
      h.db.encryptionKey.count({ where: { workspaceId: w.ws, previousWrappedKey: { not: null } } });
    expect(await kept()).toBe(1);
    await worker.sweep(new Date(Date.now() + 6 * 24 * HOUR));
    expect(await kept()).toBe(1);
    await worker.sweep(new Date(Date.now() + 8 * 24 * HOUR));
    expect(await kept()).toBe(0);
    expect((await status(w)).previousWrappingExpiresAt).toBeNull();
    const events = await h.db.auditEvent.findMany({
      where: { workspaceId: w.ws, action: 'encryption.kek_wrapping_removed' },
    });
    expect(events).toHaveLength(1);
    keys.forgetWorkspaceKeys();
    expect((await reveal(w)).status).toBe(200);
  });

  it('returns to the platform key, and then no longer needs the customer instance', async () => {
    const w = await world('byok-return');
    const before = await sealedBytes(w);
    await toCustomer(w);
    await worker.sweep(new Date());
    const back = await change(w, {
      provider: 'PLATFORM',
      settings: {},
      reason: 'Back to the platform key',
    });
    expect(back.status).toBe('APPLIED');
    await worker.sweep(new Date());
    expect(await status(w)).toMatchObject({ provider: 'PLATFORM', envelopesToRewrap: 0 });
    // The credential for the customer's provider is gone with the configuration that used it.
    expect(await h.db.workspaceKeyCredential.count()).toBe(0);
    const active = await h.db.encryptionKey.findFirstOrThrow({
      where: { workspaceId: w.ws, kmsProvider: 'kek' },
      orderBy: { keyVersion: 'desc' },
    });
    expect(active).toMatchObject({ rootProvider: 'openbao', keyVersion: 3 });

    await customer.api('PUT', 'sys/seal');
    try {
      keys.forgetWorkspaceKeys();
      expect((await api.ok(reveal(w), 200, revealedSecretSchema)).value).toBe(VALUE);
    } finally {
      await customer.api('PUT', 'sys/unseal', { key: customer.unsealKey });
    }
    expect(await sealedBytes(w)).toBe(before);
    // From the platform key there is nowhere to "return" to.
    await api.stepUp(w.owner);
    expect(
      await api.fails(
        api.call(w.owner, 'post', w.requests, {
          provider: 'PLATFORM',
          settings: {},
          reason: 'again',
        }),
        409,
      ),
    ).toBe('KEY_CHANGE_NOT_AVAILABLE');
  });

  it('refuses a proposal whose provider cannot be used, and stores no credential for it', async () => {
    const w = await world('byok-bad');
    await api.stepUp(w.owner);
    expect(
      await api.fails(
        api.call(w.owner, 'post', w.requests, {
          provider: 'VAULT_TRANSIT',
          settings: settings({ secretId: 'synthetic-wrong-secret-id' }),
          reason: 'Use our own key',
        }),
        422,
      ),
    ).toBe('KEY_PROVIDER_CHECK_FAILED');
    expect(await h.db.changeRequest.count()).toBe(0);
    expect(await h.db.workspaceKeyCredential.count()).toBe(0);

    // A request that is rejected leaves no credential behind either.
    await api.stepUp(w.owner);
    const request = await api.ok(
      api.call(w.owner, 'post', w.requests, {
        provider: 'VAULT_TRANSIT',
        settings: settings(),
        reason: 'Use our own key',
      }),
      201,
      workspaceChangeRequestSchema,
    );
    expect(await h.db.workspaceKeyCredential.count()).toBe(1);
    await api.ok(
      api.call(w.second, 'post', `${w.requests}/${request.id}/reject`, {
        revision: request.revision,
        proposalDigest: request.proposalDigest,
      }),
      200,
    );
    expect(await h.db.workspaceKeyCredential.count()).toBe(0);
    expect((await status(w)).provider).toBe('PLATFORM');
  });

  it('will not move data keys back to the local keyring while a workspace is on a customer key', async () => {
    const w = await world('byok-migrate');
    await toCustomer(w);
    const lines: string[] = [];
    const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
    const migrating = { ...env, ENCRYPTION_LEGACY_KEYRING_FILE: join(directory, 'keyring.json') };
    const code = await runOps(
      ['keys:migrate', '--to', 'local'],
      io,
      new OpsContext(io, () => migrating, h.db),
    );
    expect(code).not.toBe(0);
    expect(lines.join('\n')).toContain('1 workspaces are on a customer managed key');
    expect(await h.db.encryptionKey.count({ where: { kmsProvider: 'local' } })).toBe(0);
  });

  it('keeps the customer credential out of every answer, the audit trail and notifications', async () => {
    const w = await world('byok-leak');
    await toCustomer(w);
    await worker.sweep(new Date());
    await status(w);
    const [requests, audit, notifications, configs] = await Promise.all([
      h.db.changeRequest.findMany(),
      h.db.auditEvent.findMany(),
      h.db.notification.findMany(),
      h.db.workspaceKeyConfig.findMany(),
    ]);
    const text = [
      ...answered.filter((body) => !body.includes(VALUE)),
      JSON.stringify({ requests, audit, notifications, configs }),
    ].join('\n');
    expect(configs[0]?.settings).toMatchObject({ auth: 'approle' });
    for (const [what, secret] of [
      ['the AppRole secret id', customerLogin.secretId],
      ['the AppRole role id', customerLogin.roleId],
      ['the customer root token', customer.rootToken],
      ['the platform root token', platform.rootToken],
      ['a Transit ciphertext', 'vault:v'],
    ] as const) {
      expect(text.includes(secret), what).toBe(false);
    }
  });
});
