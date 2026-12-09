import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type DataKey,
  type DataKeyContext,
  type DevOpenBao,
  generateKeyring,
  type KeyManagementProvider,
  LocalKeyProvider,
  readKeyringFile,
  startDevOpenBao,
  type WrappedDataKey,
  writeKeyringFile,
} from '@envvault/crypto';
import { createRepositories, ENVELOPE_KINDS, type EnvelopeKind } from '@envvault/database';
import { truncateAllTables } from '@envvault/database/testing';
import { changeRequestSchema, revealedSecretSchema } from '@envvault/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Env, parseEnv } from '../src/config/env.js';
import { loadEncryption } from '../src/encryption/encryption.config.js';
import { runOps } from '../src/ops/cli.js';
import { OpsContext } from '../src/ops/context.js';
import { keysMigrate, type MigrationReport } from '../src/ops/key-migration.js';
import { Harness, type TestUser } from './support/harness.js';
import { MockVercel } from './support/mock-vercel.js';
import { client } from './support/secrets-world.js';

// Synthetic values only.
const VALUE = 'synthetic-migration-value-7c41de';
const NEXT = 'synthetic-migration-next-90ab23';
const TOKEN = 'synthetic-vercel-token-4f6a8c0e2b';
const KEY = 'envvault-platform';
const binary = process.env.INTEGRATION_TEST_OPENBAO_BIN;

/** Lets the running API change key provider the way a restart with new settings would. */
class Switchable implements KeyManagementProvider {
  constructor(public current: KeyManagementProvider) {}
  get providerId() {
    return this.current.providerId;
  }
  reads(providerId: string) {
    return this.current.reads?.(providerId) ?? providerId === this.current.providerId;
  }
  validateKeyConfiguration() {
    return this.current.validateKeyConfiguration();
  }
  getActiveKeyVersion(context?: DataKeyContext) {
    return this.current.getActiveKeyVersion(context);
  }
  listKeyMetadata() {
    return this.current.listKeyMetadata();
  }
  generateDataKey(context: DataKeyContext) {
    return this.current.generateDataKey(context);
  }
  wrapDataKey(dataKey: DataKey, context: DataKeyContext) {
    return this.current.wrapDataKey(dataKey, context);
  }
  unwrapDataKey(wrapped: WrappedDataKey, context: DataKeyContext) {
    return this.current.unwrapDataKey(wrapped, context);
  }
  rotateWrappingKey() {
    return this.current.rotateWrappingKey();
  }
}

describe.skipIf(!binary)('migration between the local keyring and workspace keys', () => {
  let bao: DevOpenBao;
  let vercel: MockVercel;
  let h: Harness;
  let api: ReturnType<typeof client>;
  let directory: string;
  let keyringPath: string;
  let secretIdPath: string;
  let roleId: string;
  let provider: Switchable;
  const lines: string[] = [];

  const openbaoEnv = (legacy: boolean): Env =>
    parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: process.env.TEST_DATABASE_URL,
      CORS_ORIGINS: 'http://localhost:3000',
      NEON_AUTH_BASE_URL: 'https://ep-example.neonauth.us-east-1.aws.neon.tech/neondb/auth',
      ENCRYPTION_PROVIDER: 'openbao',
      OPENBAO_ADDR: bao.address,
      OPENBAO_TRANSIT_KEY: KEY,
      OPENBAO_ROLE_ID: roleId,
      OPENBAO_SECRET_ID_FILE: secretIdPath,
      ...(legacy ? { ENCRYPTION_LEGACY_KEYRING_FILE: keyringPath } : {}),
    });

  const ops = (env: Env) =>
    new OpsContext(
      { out: (line) => lines.push(line), err: (line) => lines.push(line) },
      () => env,
      h.db,
    );

  /** The API as it runs before the migration: the local keyring only. */
  async function useLocal() {
    provider.current = new LocalKeyProvider(await readKeyringFile(keyringPath), {
      nodeEnv: 'test',
    });
  }

  /** The API as it runs after cut over: workspace keys only, no keyring named. */
  async function useWorkspaceKeysOnly() {
    const runtime = await loadEncryption(openbaoEnv(false));
    if (runtime.status !== 'ready' || !runtime.workspaceKeys) throw new Error('not configured');
    runtime.workspaceKeys.attach(h.db);
    provider.current = runtime.provider;
  }

  /** The API during the migration: writes go to workspace keys, old envelopes stay readable. */
  async function useBoth() {
    const runtime = await loadEncryption(openbaoEnv(true));
    if (runtime.status !== 'ready' || !runtime.workspaceKeys) throw new Error('not configured');
    runtime.workspaceKeys.attach(h.db);
    provider.current = runtime.provider;
  }

  beforeAll(async () => {
    bao = await startDevOpenBao(binary ?? '');
    await bao.api('POST', 'sys/mounts/transit', { type: 'transit' });
    await bao.api('POST', `transit/keys/${KEY}`, { type: 'aes256-gcm96', derived: true });
    const policy = ['encrypt', 'decrypt']
      .map((op) => `path "transit/${op}/${KEY}" { capabilities = ["update"] }`)
      .join('\n');
    await bao.api('PUT', 'sys/policies/acl/envvault-api', { policy });
    await bao.api('POST', 'sys/auth/approle', { type: 'approle' });
    await bao.api('POST', 'auth/approle/role/envvault-api', {
      token_policies: ['envvault-api'],
      token_no_default_policy: true,
    });
    const field = (response: { data: unknown }, name: string) =>
      (response.data as { data: Record<string, string> }).data[name] ?? '';
    roleId = field(await bao.api('GET', 'auth/approle/role/envvault-api/role-id'), 'role_id');
    directory = mkdtempSync(join(tmpdir(), 'envvault-migrate-'));
    secretIdPath = join(directory, 'secret-id');
    writeFileSync(
      secretIdPath,
      field(await bao.api('POST', 'auth/approle/role/envvault-api/secret-id'), 'secret_id'),
      { mode: 0o600 },
    );
    keyringPath = join(directory, 'keyring.json');
    await writeKeyringFile(keyringPath, generateKeyring());
    vercel = await MockVercel.start();
    provider = new Switchable(
      new LocalKeyProvider(await readKeyringFile(keyringPath), { nodeEnv: 'test' }),
    );
    h = await Harness.start(
      { VERCEL_API_URL: vercel.url, STEP_UP_RATE_LIMIT: '100' },
      { encryption: { status: 'ready', provider } },
    );
    api = client(h);
  }, 60_000);

  afterAll(async () => {
    await h.stop();
    await vercel.stop();
    await bao.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await truncateAllTables(h.db);
    await useLocal();
    lines.length = 0;
    vercel.reset();
    vercel.tokens.set(TOKEN, {
      userId: 'user_synthetic',
      username: 'synthetic',
      teams: ['team_a'],
    });
  });

  /** One workspace holding an envelope of every kind, written with whatever provider is in use. */
  async function populate(label: string) {
    const w = await api.world(label);
    const base = `/workspaces/${w.ws}/projects/${w.project}`;
    const dev = `${base}/environments/${w.dev}`;
    const kept = await api.createSecret(w.owner, w.secrets(w.dev), { key: 'KEPT', value: VALUE });
    await api.ok(
      api.call(w.owner, 'patch', `${w.secrets(w.dev)}/${kept.id}`, {
        expectedRevision: 1,
        value: NEXT,
      }),
      200,
    );
    await api.stepUp(w.owner);
    await api.ok(
      api.call(w.owner, 'post', `${base}/integrations/vercel`, {
        name: 'Vercel web',
        token: TOKEN,
        teamId: 'team_a',
      }),
      201,
    );
    const request = await api.ok(
      api.call(w.owner, 'post', `${dev}/change-requests`, {
        kind: 'SECRET_CHANGE',
        title: 'Add a key',
        items: [{ operation: 'CREATE', key: 'PROPOSED', value: VALUE }],
      }),
      201,
      changeRequestSchema,
    );
    const rotated = await api.createSecret(w.owner, w.secrets(w.dev), {
      key: 'ROTATED',
      value: VALUE,
    });
    await api.ok(
      api.call(w.owner, 'put', `${dev}/secrets/${rotated.id}/lifecycle`, { mode: 'MANUAL' }),
      200,
    );
    await api.stepUp(w.owner);
    // With the worker off the replacement waits, sealed, on the rotation row.
    await api.ok(
      api.call(w.owner, 'post', `${dev}/secrets/${rotated.id}/rotations`, { value: NEXT }),
      201,
    );
    return { ...w, keptId: kept.id, requestId: request.id, base };
  }

  /** Every stored envelope: who wraps it, and the bytes a migration must never touch. */
  async function envelopes() {
    const repos = createRepositories(h.db);
    const found: Record<
      string,
      { kind: EnvelopeKind; provider: string; sealed: string; key: string }
    > = {};
    for (const kind of ENVELOPE_KINDS) {
      for (const source of ['local', 'kek']) {
        for (const row of await repos.keyMigration.page(kind, source, 500)) {
          found[`${kind}:${row.id}`] = {
            kind,
            provider: row.kmsProvider,
            sealed: Buffer.concat([row.iv, row.authTag, row.ciphertext]).toString('hex'),
            key: row.encryptedDataKey.toString('hex'),
          };
        }
      }
    }
    return found;
  }

  const providersOf = (all: Awaited<ReturnType<typeof envelopes>>) =>
    [...new Set(Object.values(all).map((e) => e.provider))].sort();
  const kindsOf = (all: Awaited<ReturnType<typeof envelopes>>) =>
    [...new Set(Object.values(all).map((e) => e.kind))].sort();
  const sealedOf = (all: Awaited<ReturnType<typeof envelopes>>) =>
    Object.fromEntries(Object.entries(all).map(([id, e]) => [id, e.sealed]));

  const reveal = async (user: TestUser, path: string, id: string) =>
    (await api.ok(api.call(user, 'post', `${path}/${id}/reveal`), 200, revealedSecretSchema)).value;

  const migrate = (to: 'kek' | 'local', extra: Partial<Parameters<typeof keysMigrate>[1]> = {}) =>
    keysMigrate(ops(openbaoEnv(true)), { to, dryRun: false, batchSize: 3, ...extra });

  it('moves every kind of envelope onto workspace keys and leaves each ciphertext as it was', async () => {
    const one = await populate('mig-one');
    const two = await populate('mig-two');
    const before = await envelopes();
    expect(kindsOf(before)).toEqual([...ENVELOPE_KINDS].sort());
    expect(providersOf(before)).toEqual(['local']);
    const total = Object.keys(before).length;
    expect(total).toBe(12);

    const dry = await migrate('kek', { dryRun: true });
    expect(dry).toMatchObject({ processed: 0, moved: 0 });
    expect(Object.values(dry.pending).reduce((a, b) => a + b, 0)).toBe(total);
    expect(await envelopes()).toEqual(before);

    const report = await migrate('kek');
    expect(report).toMatchObject({
      processed: total,
      moved: total,
      skippedConcurrent: 0,
      failed: [],
      interrupted: false,
    });
    const after = await envelopes();
    expect(providersOf(after)).toEqual(['kek']);
    expect(sealedOf(after)).toEqual(sealedOf(before));
    for (const id of Object.keys(before)) expect(after[id]?.key).not.toBe(before[id]?.key);
    // One workspace key each, wrapped by OpenBao.
    const keys = await h.db.encryptionKey.findMany({ where: { kmsProvider: 'kek' } });
    expect(keys.map((k) => k.workspaceId).sort()).toEqual([one.ws, two.ws].sort());
    expect(new Set(keys.map((k) => k.rootProvider))).toEqual(new Set(['openbao']));

    // After cut over the API needs OpenBao alone.
    await useWorkspaceKeysOnly();
    expect(await reveal(one.owner, one.secrets(one.dev), one.keptId)).toBe(NEXT);
    expect(await reveal(two.owner, two.secrets(two.dev), two.keptId)).toBe(NEXT);
    expect(
      await runOps(
        ['keys:verify'],
        { out: (l) => lines.push(l), err: (l) => lines.push(l) },
        ops(openbaoEnv(false)),
      ),
    ).toBe(0);
    expect(lines.join('\n')).toContain(`Checked ${String(total)} envelopes: 0 failed.`);
    expect((await migrate('kek')).processed).toBe(0);
  });

  it('continues an interrupted run where it stopped', async () => {
    await populate('mig-stop');
    const before = await envelopes();
    const total = Object.keys(before).length;
    const controller = new AbortController();
    const first = await migrate('kek', {
      signal: controller.signal,
      onItem: (report: Readonly<MigrationReport>) => {
        if (report.processed === 2) controller.abort();
      },
    });
    expect(first).toMatchObject({ processed: 2, moved: 2, interrupted: true });
    expect(providersOf(await envelopes())).toEqual(['kek', 'local']);
    const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
    expect(await runOps(['keys:status'], io, ops(openbaoEnv(true)))).toBe(3);
    expect(lines.join('\n')).toContain('a migration is in progress or was interrupted');

    // Both kinds stay readable in between.
    await useBoth();
    const rest = await migrate('kek');
    expect(rest).toMatchObject({ processed: total - 2, moved: total - 2, interrupted: false });
    const after = await envelopes();
    expect(providersOf(after)).toEqual(['kek']);
    expect(sealedOf(after)).toEqual(sealedOf(before));
    expect(await runOps(['keys:status'], io, ops(openbaoEnv(true)))).toBe(0);
  });

  it('moves each envelope once when two runs overlap', async () => {
    await populate('mig-race');
    const before = await envelopes();
    const total = Object.keys(before).length;
    const [a, b] = await Promise.all([migrate('kek'), migrate('kek')]);
    expect(a.failed).toEqual([]);
    expect(b.failed).toEqual([]);
    expect(a.moved + b.moved).toBe(total);
    const after = await envelopes();
    expect(providersOf(after)).toEqual(['kek']);
    expect(sealedOf(after)).toEqual(sealedOf(before));
    await useWorkspaceKeysOnly();
    const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
    expect(await runOps(['keys:verify'], io, ops(openbaoEnv(false)))).toBe(0);
  });

  it('rewraps back to the local keyring, new writes included, and then needs nothing else', async () => {
    const w = await populate('mig-back');
    const original = await envelopes();
    await migrate('kek');
    await useBoth();
    // Written while the new path was in use.
    const added = await api.createSecret(w.owner, w.secrets(w.dev), { key: 'ADDED', value: VALUE });
    const migrated = await envelopes();
    expect(providersOf(migrated)).toEqual(['kek']);
    const total = Object.keys(migrated).length;
    expect(total).toBe(Object.keys(original).length + 1);

    const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
    expect(await runOps(['keys:migrate', '--to', 'local'], io, ops(openbaoEnv(true)))).toBe(0);
    expect(lines.join('\n')).toContain(`${String(total)} moved`);
    const back = await envelopes();
    expect(providersOf(back)).toEqual(['local']);
    expect(sealedOf(back)).toEqual(sealedOf(migrated));
    for (const [id, sealed] of Object.entries(sealedOf(original)))
      expect(back[id]?.sealed).toBe(sealed);

    // Written out when asked, for a run whose numbers are reported to a person.
    if (process.env.KEY_MIGRATION_REPORT) {
      const rows = ENVELOPE_KINDS.map((kind) => {
        const ids = Object.keys(migrated).filter((id) => migrated[id]?.kind === kind);
        const same = (a: typeof migrated, b: typeof migrated) =>
          ids.filter((id) => a[id] !== undefined && a[id].sealed === b[id]?.sealed).length;
        return {
          kind,
          envelopes: ids.length,
          writtenBeforeMigration: ids.filter((id) => original[id]).length,
          ciphertextIdenticalAfterForward: same(original, migrated),
          ciphertextIdenticalAfterReverse: same(migrated, back),
          wrappedKeyChangedByForward: ids.filter(
            (id) => original[id] && original[id].key !== migrated[id]?.key,
          ).length,
          wrappedKeyChangedByReverse: ids.filter((id) => migrated[id]?.key !== back[id]?.key)
            .length,
          providerAfterForward: [...new Set(ids.map((id) => migrated[id]?.provider))].join(','),
          providerAfterReverse: [...new Set(ids.map((id) => back[id]?.provider))].join(','),
        };
      });
      writeFileSync(process.env.KEY_MIGRATION_REPORT, JSON.stringify(rows, null, 2));
    }

    // The keyring alone reads everything again, and OpenBao is not asked.
    await useLocal();
    await bao.api('PUT', 'sys/seal');
    try {
      expect(await reveal(w.owner, w.secrets(w.dev), w.keptId)).toBe(NEXT);
      expect(await reveal(w.owner, w.secrets(w.dev), added.id)).toBe(VALUE);
    } finally {
      await bao.api('PUT', 'sys/unseal', { key: bao.unsealKey });
    }
  });

  it('is refused after cut over, when no keyring is named, and changes nothing', async () => {
    await populate('mig-cut');
    const before = await envelopes();
    const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
    for (const args of [['keys:migrate'], ['keys:migrate', '--to', 'local']]) {
      expect(await runOps(args, io, ops(openbaoEnv(false)))).not.toBe(0);
    }
    expect(lines.join('\n')).toContain('After cut over there is no keyring to migrate from or to');
    expect(await runOps(['keys:migrate', '--to', 'elsewhere'], io, ops(openbaoEnv(true)))).toBe(2);
    expect(await envelopes()).toEqual(before);
  });

  it('changes nothing while OpenBao is sealed', async () => {
    await populate('mig-sealed');
    const before = await envelopes();
    await bao.api('PUT', 'sys/seal');
    try {
      const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
      expect(await runOps(['keys:migrate'], io, ops(openbaoEnv(true)))).not.toBe(0);
      expect(lines.join('\n')).toContain('KEY_PROVIDER_UNAVAILABLE');
    } finally {
      await bao.api('PUT', 'sys/unseal', { key: bao.unsealKey });
    }
    expect(await envelopes()).toEqual(before);
  });

  it('records each run in the audit trail without ids of values or any key', async () => {
    await populate('mig-audit');
    await migrate('kek');
    const events = await h.db.auditEvent.findMany({
      where: { action: { startsWith: 'encryption.migration_' } },
      orderBy: { occurredAt: 'asc' },
    });
    expect(events.map((e) => [e.action, e.outcome])).toEqual([
      ['encryption.migration_started', 'SUCCESS'],
      ['encryption.migration_completed', 'SUCCESS'],
    ]);
    expect(events[1]?.metadata).toMatchObject({ target: 'kek', moved: 6, failed: 0 });
    const text = JSON.stringify(events) + lines.join('\n');
    for (const forbidden of [VALUE, NEXT, TOKEN, bao.rootToken, 'vault:v']) {
      expect(text).not.toContain(forbidden);
    }
  });
});
