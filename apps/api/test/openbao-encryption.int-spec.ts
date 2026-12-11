import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import {
  type DevOpenBao,
  encodeProviderContext,
  generateKeyring,
  LocalKeyProvider,
  startDevOpenBao,
  workspaceKekContext,
} from '@envvault/crypto';
import { truncateAllTables } from '@envvault/database/testing';
import { revealedSecretSchema } from '@envvault/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../src/config/env.js';
import { loadEncryption } from '../src/encryption/encryption.config.js';
import { KeyManagementService } from '../src/encryption/key-management.service.js';
import { LifecycleWorkerService } from '../src/lifecycle/lifecycle-worker.service.js';
import { Harness, type TestUser } from './support/harness.js';
import { MockVercel } from './support/mock-vercel.js';
import { client } from './support/secrets-world.js';

// Synthetic values only.
const VALUE = 'synthetic-openbao-value-3e9d17';
const KEY = 'envvault-platform';
const binary = process.env.INTEGRATION_TEST_OPENBAO_BIN;

// An explicit deny: what a customer or operator does to take access away.
const DENY = 'path "transit/*" { capabilities = ["deny"] }';
const ALLOW = ['encrypt', 'decrypt']
  .map((op) => `path "transit/${op}/${KEY}" { capabilities = ["update"] }`)
  .join('\n');

describe.skipIf(!binary)('secrets under a platform key in OpenBao', () => {
  let bao: DevOpenBao;
  let h: Harness;
  let api: ReturnType<typeof client>;
  let keys: KeyManagementService;
  let worker: LifecycleWorkerService;
  let directory: string;
  let roleId: string;
  let secretId: string;
  let vercel: MockVercel;
  const logged: string[] = [];
  const answered: string[] = [];

  const field = (response: { data: unknown }, name: string) =>
    (response.data as { data: Record<string, string> }).data[name] ?? '';

  async function boot(secretIdFile: string) {
    const config = {
      ENCRYPTION_PROVIDER: 'openbao',
      OPENBAO_ADDR: bao.address,
      OPENBAO_TRANSIT_KEY: KEY,
      OPENBAO_ROLE_ID: roleId,
      OPENBAO_SECRET_ID_FILE: secretIdFile,
      ENCRYPTION_KEK_CACHE_TTL_SECONDS: '30',
      VERCEL_API_URL: vercel.url,
      STEP_UP_RATE_LIMIT: '100',
    };
    const env = parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: process.env.TEST_DATABASE_URL,
      CORS_ORIGINS: 'http://localhost:3000',
      NEON_AUTH_BASE_URL: 'https://ep-example.neonauth.us-east-1.aws.neon.tech/neondb/auth',
      ...config,
    });
    return { config, runtime: await loadEncryption(env) };
  }

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
      });
    }
    vercel = await MockVercel.start();
    bao = await startDevOpenBao(binary ?? '');
    await bao.api('POST', 'sys/mounts/transit', { type: 'transit' });
    await bao.api('POST', `transit/keys/${KEY}`, { type: 'aes256-gcm96', derived: true });
    await bao.api('PUT', 'sys/policies/acl/envvault-api', { policy: ALLOW });
    await bao.api('POST', 'sys/auth/approle', { type: 'approle' });
    await bao.api('POST', 'auth/approle/role/envvault-api', {
      token_policies: ['envvault-api'],
      token_no_default_policy: true,
      token_ttl: '10m',
    });
    roleId = field(await bao.api('GET', 'auth/approle/role/envvault-api/role-id'), 'role_id');
    secretId = field(
      await bao.api('POST', 'auth/approle/role/envvault-api/secret-id'),
      'secret_id',
    );
    directory = mkdtempSync(join(tmpdir(), 'envvault-openbao-'));
    writeFileSync(join(directory, 'secret-id'), `${secretId}\n`, { mode: 0o600 });
    const { config, runtime } = await boot(join(directory, 'secret-id'));
    expect(runtime.status === 'ready' && runtime.workspaceKeys?.startupProblem).toBeNull();
    h = await Harness.start(config, { encryption: runtime });
    api = client(h);
    keys = h.app.get(KeyManagementService);
    worker = h.app.get(LifecycleWorkerService);
  }, 60_000);

  afterAll(async () => {
    await h.stop();
    await vercel.stop();
    await bao.stop();
    rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    await truncateAllTables(h.db);
    keys.forgetWorkspaceKeys();
  });

  /** Sends a request and keeps its body for the leak check. */
  async function send(user: TestUser, method: 'get' | 'post', path: string, body?: object) {
    const response = await api.call(user, method, path, body);
    answered.push(JSON.stringify(response.body));
    return response;
  }
  const reveal = (user: TestUser, path: string, id: string) =>
    send(user, 'post', `${path}/${id}/reveal`);

  /** The workspace key in clear, read straight from OpenBao with its root token. */
  async function clearWorkspaceKey(workspaceId: string): Promise<Buffer> {
    const row = await h.db.encryptionKey.findFirstOrThrow({
      where: { workspaceId, kmsProvider: 'kek' },
    });
    const context = encodeProviderContext(
      workspaceKekContext({ workspaceId, keyId: row.id, keyVersion: row.keyVersion ?? 0 }),
    );
    const opened = await bao.api('POST', `transit/decrypt/${KEY}`, {
      ciphertext: Buffer.from(row.wrappedKey ?? []).toString('utf8'),
      context: context.toString('base64'),
    });
    expect(opened.status).toBe(200);
    return Buffer.from(field(opened, 'plaintext'), 'base64');
  }

  it('stores and reveals through a workspace key that OpenBao wraps', async () => {
    const w = await api.world('bao');
    const path = w.secrets(w.dev);
    const created = await api.createSecret(w.owner, path, { key: 'API_TOKEN', value: VALUE });
    const revealed = await api.ok(reveal(w.owner, path, created.id), 200, revealedSecretSchema);
    expect(revealed.value).toBe(VALUE);

    const rows = await h.db.encryptionKey.findMany({ where: { workspaceId: w.ws } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kmsProvider: 'kek',
      status: 'ACTIVE',
      keyVersion: 1,
      rootProvider: 'openbao',
      rootKeyRef: `transit/${KEY}`,
      rootKeyVersion: 1,
    });
    expect(Buffer.from(rows[0]?.wrappedKey ?? []).toString('utf8')).toMatch(/^vault:v1:/);
    const version = await h.db.secretVersion.findFirstOrThrow({ where: { secretId: created.id } });
    expect(version.encryptionKeyId).toBe(rows[0]?.id);
    expect(version.encryptedDataKey).toHaveLength(61);
    expect((await clearWorkspaceKey(w.ws)).length).toBe(32);
  });

  it('gives each workspace its own key, bound to that workspace', async () => {
    const one = await api.world('bao-one');
    const two = await api.world('bao-two');
    await api.createSecret(one.owner, one.secrets(one.dev), { key: 'A', value: VALUE });
    await api.createSecret(two.owner, two.secrets(two.dev), { key: 'A', value: VALUE });
    const [a, b] = [await clearWorkspaceKey(one.ws), await clearWorkspaceKey(two.ws)];
    expect(a.equals(b)).toBe(false);

    const row = await h.db.encryptionKey.findFirstOrThrow({ where: { workspaceId: one.ws } });
    const foreign = encodeProviderContext(
      workspaceKekContext({ workspaceId: two.ws, keyId: row.id, keyVersion: 1 }),
    );
    const moved = await bao.api('POST', `transit/decrypt/${KEY}`, {
      ciphertext: Buffer.from(row.wrappedKey ?? []).toString('utf8'),
      context: foreign.toString('base64'),
    });
    expect(moved.status).toBe(400);
  });

  it('fails closed while OpenBao is sealed, keeps the rest working and raises an alert', async () => {
    const w = await api.world('bao-sealed');
    const path = w.secrets(w.dev);
    const created = await api.createSecret(w.owner, path, { key: 'API_TOKEN', value: VALUE });

    expect((await bao.api('PUT', 'sys/seal')).status).toBe(204);
    try {
      // Still readable from memory: this is the cache period, and the revocation delay.
      expect((await reveal(w.owner, path, created.id)).status).toBe(200);
      keys.forgetWorkspaceKeys(w.ws);

      for (let i = 0; i < 3; i += 1) {
        const refused = await reveal(w.owner, path, created.id);
        expect(refused.status).toBe(503);
        expect(refused.body).toMatchObject({ error: { code: 'KEY_PROVIDER_UNAVAILABLE' } });
      }
      const write = await send(w.owner, 'post', path, { key: 'OTHER', value: VALUE });
      expect(write.status).toBe(503);
      expect(write.body).toMatchObject({ error: { code: 'KEY_PROVIDER_UNAVAILABLE' } });
      expect(await h.db.secret.count({ where: { key: 'OTHER' } })).toBe(0);

      // What needs no key keeps working.
      expect((await send(w.owner, 'get', path)).status).toBe(200);
      expect((await send(w.owner, 'get', `/workspaces/${w.ws}/members`)).status).toBe(200);
      const ready = await h.api().get('/api/v1/health/ready');
      expect(ready.status).toBe(200);
      expect(ready.body).toMatchObject({ checks: { encryption: { status: 'down' } } });
      const shown = await send(w.owner, 'get', `/workspaces/${w.ws}/encryption`);
      expect(shown.body).toMatchObject({ provider: 'PLATFORM', status: 'UNREACHABLE' });

      await worker.tick(new Date());
      await worker.settled();
      const alerts = await h.db.securityAlert.findMany({ where: { workspaceId: w.ws } });
      expect(alerts.map((a) => [a.type, a.severity, a.kind])).toContainEqual([
        'encryption.provider_unavailable',
        'HIGH',
        'EVENT',
      ]);
    } finally {
      expect((await bao.api('PUT', 'sys/unseal', { key: bao.unsealKey })).status).toBe(200);
    }
    // The failure is remembered for ten seconds; a new look starts clean.
    keys.forgetWorkspaceKeys();
    const again = await api.ok(reveal(w.owner, path, created.id), 200, revealedSecretSchema);
    expect(again.value).toBe(VALUE);
  });

  it('reports refused access as its own error and raises a critical alert at once', async () => {
    const w = await api.world('bao-denied');
    const path = w.secrets(w.dev);
    const created = await api.createSecret(w.owner, path, { key: 'API_TOKEN', value: VALUE });

    expect((await bao.api('PUT', 'sys/policies/acl/envvault-api', { policy: DENY })).status).toBe(
      204,
    );
    try {
      keys.forgetWorkspaceKeys(w.ws);
      const refused = await reveal(w.owner, path, created.id);
      expect(refused.status).toBe(503);
      expect(refused.body).toMatchObject({ error: { code: 'KEY_ACCESS_DENIED' } });
      const write = await send(w.owner, 'post', path, { key: 'OTHER', value: VALUE });
      expect(write.body).toMatchObject({ error: { code: 'KEY_ACCESS_DENIED' } });

      await worker.tick(new Date());
      await worker.settled();
      const alerts = await h.db.securityAlert.findMany({ where: { workspaceId: w.ws } });
      expect(alerts.map((a) => [a.type, a.severity])).toContainEqual([
        'encryption.key_access_denied',
        'CRITICAL',
      ]);
      const notified = await h.db.notification.count({ where: { workspaceId: w.ws } });
      expect(notified).toBeGreaterThan(0);
    } finally {
      await bao.api('PUT', 'sys/policies/acl/envvault-api', { policy: ALLOW });
    }
    keys.forgetWorkspaceKeys();
    expect((await reveal(w.owner, path, created.id)).status).toBe(200);
  });

  it('fails an integration credential closed too, and raises the same alert', async () => {
    // Synthetic token for the stand in for Vercel.
    const token = 'synthetic-vercel-token-5b7d2c9e01';
    vercel.reset();
    vercel.tokens.set(token, {
      userId: 'user_synthetic',
      username: 'synthetic',
      teams: ['team_a'],
    });
    const w = await api.world('bao-integration');
    const base = `/workspaces/${w.ws}/projects/${w.project}/integrations`;
    const connect = async () => {
      await api.stepUp(w.owner);
      return send(w.owner, 'post', `${base}/vercel`, {
        name: 'Vercel web',
        token,
        teamId: 'team_a',
      });
    };

    expect((await bao.api('PUT', 'sys/policies/acl/envvault-api', { policy: DENY })).status).toBe(
      204,
    );
    try {
      keys.forgetWorkspaceKeys();
      const refused = await connect();
      expect(refused.status).toBe(503);
      expect(refused.body).toMatchObject({ error: { code: 'KEY_ACCESS_DENIED' } });
      expect(await h.db.integrationConnection.count()).toBe(0);
      const recorded = await h.db.auditEvent.findMany({
        where: { workspaceId: w.ws, action: 'encryption.key_access_denied' },
      });
      expect(recorded.map((e) => [e.actorType, e.outcome, e.metadata])).toEqual([
        ['SYSTEM', 'FAILURE', { errorCode: 'KEY_ACCESS_DENIED', source: 'integration_credential' }],
      ]);
      await worker.tick(new Date());
      await worker.settled();
      const alerts = await h.db.securityAlert.findMany({ where: { workspaceId: w.ws } });
      expect(alerts.map((a) => [a.type, a.severity])).toContainEqual([
        'encryption.key_access_denied',
        'CRITICAL',
      ]);
    } finally {
      await bao.api('PUT', 'sys/policies/acl/envvault-api', { policy: ALLOW });
    }
    keys.forgetWorkspaceKeys();
    expect((await connect()).status).toBe(201);
    const stored = JSON.stringify(await h.db.integrationConnection.findMany(), (_k, v: unknown) =>
      v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v,
    );
    expect(stored).not.toContain(token);
  });

  it('treats a rejected AppRole credential as refused access, not as an outage', async () => {
    const wrong = join(directory, 'wrong-secret-id');
    writeFileSync(wrong, 'synthetic-not-the-secret-id\n', { mode: 0o600 });
    const { runtime } = await boot(wrong);
    expect(runtime.status).toBe('ready');
    if (runtime.status !== 'ready') return;
    expect(runtime.workspaceKeys?.startupProblem).toBe('KEY_ACCESS_DENIED');
    const context = workspaceKekContext({
      workspaceId: randomUUID(),
      keyId: randomUUID(),
      keyVersion: 1,
    });
    const attempt = () =>
      runtime.workspaceKeys?.root
        .generateDataKey(context)
        .catch((error: unknown) => (error as { code?: string }).code);
    // Every request in the backoff gets the same answer.
    expect(await Promise.all([attempt(), attempt(), attempt()])).toEqual([
      'KEY_ACCESS_DENIED',
      'KEY_ACCESS_DENIED',
      'KEY_ACCESS_DENIED',
    ]);
  });

  it('never falls back to a local keyring', async () => {
    const w = await api.world('bao-nofallback');
    const path = w.secrets(w.dev);
    const created = await api.createSecret(w.owner, path, { key: 'API_TOKEN', value: VALUE });
    expect(await h.db.encryptionKey.count({ where: { kmsProvider: 'local' } })).toBe(0);
    await bao.api('PUT', 'sys/seal');
    try {
      keys.forgetWorkspaceKeys();
      expect((await reveal(w.owner, path, created.id)).status).toBe(503);
      expect(await h.db.encryptionKey.count({ where: { kmsProvider: 'local' } })).toBe(0);
    } finally {
      await bao.api('PUT', 'sys/unseal', { key: bao.unsealKey });
    }
  });

  it('keeps keys, tokens and provider answers out of logs, responses, alerts and the audit trail', async () => {
    const w = await api.world('bao-leaks');
    const path = w.secrets(w.dev);
    const created = await api.createSecret(w.owner, path, { key: 'API_TOKEN', value: VALUE });
    const kek = await clearWorkspaceKey(w.ws);
    const wrapped = Buffer.from(
      (await h.db.encryptionKey.findFirstOrThrow({ where: { workspaceId: w.ws } })).wrappedKey ??
        [],
    ).toString('utf8');

    // One pass through each failure, so each kind of message exists.
    await bao.api('PUT', 'sys/seal');
    keys.forgetWorkspaceKeys();
    for (let i = 0; i < 3; i += 1) await reveal(w.owner, path, created.id);
    await bao.api('PUT', 'sys/unseal', { key: bao.unsealKey });
    expect((await bao.api('PUT', 'sys/policies/acl/envvault-api', { policy: DENY })).status).toBe(
      204,
    );
    keys.forgetWorkspaceKeys();
    await reveal(w.owner, path, created.id);
    await send(w.owner, 'post', path, { key: 'OTHER', value: VALUE });
    await bao.api('PUT', 'sys/policies/acl/envvault-api', { policy: ALLOW });
    await worker.tick(new Date());
    await worker.settled();

    const [audit, alerts, notifications] = await Promise.all([
      h.db.auditEvent.findMany(),
      h.db.securityAlert.findMany(),
      h.db.notification.findMany(),
    ]);
    expect(alerts.length).toBeGreaterThanOrEqual(2);
    expect(logged.some((line) => line.includes('KEY_PROVIDER_UNAVAILABLE'))).toBe(true);
    const everything = [
      ...logged,
      // The reveal that worked returned the value; it is not part of this check.
      ...answered.filter((body) => !body.includes(VALUE)),
      JSON.stringify({ audit, alerts, notifications }),
    ].join('\n');

    const forbidden: [string, string | RegExp][] = [
      ['workspace key (base64)', kek.toString('base64')],
      ['workspace key (hex)', kek.toString('hex')],
      ['wrapped workspace key', wrapped],
      ['root token', bao.rootToken],
      ['unseal key', bao.unsealKey],
      ['AppRole secret id', secretId],
      ['AppRole role id', roleId],
      ['a provider token', /\bs\.[A-Za-z0-9]{20,}/],
      ['a Transit ciphertext', /vault:v\d+:/],
      ['the provider address', bao.address],
      ['provider text: denied', /permission denied/i],
      ['provider text: sealed', /is sealed/i],
      ['the secret id file', join(directory, 'secret-id')],
      ['the value', VALUE],
    ];
    for (const [what, pattern] of forbidden) {
      const found =
        typeof pattern === 'string' ? everything.includes(pattern) : pattern.test(everything);
      expect(found, what).toBe(false);
    }
  });
});

describe('without openbao, nothing changes', () => {
  let h: Harness;
  let api: ReturnType<typeof client>;

  beforeAll(async () => {
    h = await Harness.start(
      {},
      {
        encryption: {
          status: 'ready',
          provider: new LocalKeyProvider(generateKeyring(), { nodeEnv: 'test' }),
        },
      },
    );
    api = client(h);
  });

  afterAll(async () => {
    await h.stop();
  });

  it('wraps data keys with the local keyring directly, with no workspace key', async () => {
    await truncateAllTables(h.db);
    const w = await api.world('plain');
    const path = w.secrets(w.dev);
    const created = await api.createSecret(w.owner, path, { key: 'API_TOKEN', value: VALUE });
    const revealed = await api.ok(
      api.call(w.owner, 'post', `${path}/${created.id}/reveal`),
      200,
      revealedSecretSchema,
    );
    expect(revealed.value).toBe(VALUE);

    const rows = await h.db.encryptionKey.findMany({ where: { workspaceId: w.ws } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kmsProvider: 'local',
      status: 'ACTIVE',
      keyVersion: null,
      wrappedKey: null,
      rootProvider: null,
      rootKeyRef: null,
      rootKeyVersion: null,
    });
    expect(rows[0]?.kmsKeyRef).toMatch(/^local-/);
    const version = await h.db.secretVersion.findFirstOrThrow({ where: { secretId: created.id } });
    expect(version.encryptedDataKey).toHaveLength(61);
    expect(h.app.get(KeyManagementService).usesExternalProvider).toBe(false);
    const ready = await h.api().get('/api/v1/health/ready');
    expect(ready.body).toMatchObject({ status: 'ok', checks: { encryption: { status: 'up' } } });
    expect(await h.db.securityAlert.count({ where: { type: { startsWith: 'encryption.' } } })).toBe(
      0,
    );
  });
});
