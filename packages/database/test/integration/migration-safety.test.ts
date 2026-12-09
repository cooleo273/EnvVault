import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../../src/client.js';

/**
 * Runs the real Prisma migration runner against a separate disposable
 * database, stopping before a migration to load representative legacy data,
 * then applies the migration and checks that every row survived.
 */

const PACKAGE_DIR = fileURLToPath(new URL('../..', import.meta.url));
const MIGRATIONS_DIR = join(PACKAGE_DIR, 'prisma', 'migrations');
const ALL = readdirSync(MIGRATIONS_DIR)
  .filter((name) => /^\d{14}_/.test(name))
  .sort();
const SECRETS_CRUD = '20261021090000_secrets_crud';
const HISTORY = '20261022090000_secret_version_history';

function sibling(url: string, suffix: string): string {
  const parsed = new URL(url);
  parsed.pathname = `${parsed.pathname.replace(/^\//, '')}_${suffix}`;
  parsed.pathname = `/${parsed.pathname.replace(/^\//, '')}`;
  return parsed.toString();
}

const baseUrl = process.env.TEST_DATABASE_URL ?? '';
const url = sibling(baseUrl, 'migrations');
const databaseName = new URL(url).pathname.slice(1);

/** Applies exactly `names` (in order) with `prisma migrate deploy`, optionally replacing one script. */
function deploy(names: string[], override?: { name: string; sql: string }): void {
  const workdir = mkdtempSync(join(tmpdir(), 'envvault-migrations-'));
  try {
    const target = join(workdir, 'migrations');
    for (const name of names)
      cpSync(join(MIGRATIONS_DIR, name), join(target, name), { recursive: true });
    cpSync(join(MIGRATIONS_DIR, 'migration_lock.toml'), join(target, 'migration_lock.toml'));
    if (override) writeFileSync(join(target, override.name, 'migration.sql'), override.sql);
    const config = join(workdir, 'prisma.config.mjs');
    writeFileSync(
      config,
      `export default ${JSON.stringify({
        schema: join(PACKAGE_DIR, 'prisma', 'schema'),
        migrations: { path: target },
        datasource: { url },
      })};\n`,
    );
    execSync(`pnpm exec prisma migrate deploy --config ${JSON.stringify(config)}`, {
      cwd: PACKAGE_DIR,
      // Pinned so nothing can fall back to a developer's .env (for example a Neon URL).
      env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
      stdio: 'pipe',
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

async function recreateDatabase(): Promise<void> {
  if (!/test/i.test(databaseName)) throw new Error(`Refusing to use ${databaseName}`);
  const admin = createPrismaClient({ connectionString: baseUrl });
  try {
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await admin.$disconnect();
  }
}

const LEGACY_TYPES = [
  'GENERIC',
  'API_KEY',
  'PASSWORD',
  'CONNECTION_STRING',
  'CERTIFICATE',
  'PRIVATE_KEY',
  'JSON',
] as const;

const EXPECTED: Record<(typeof LEGACY_TYPES)[number], string> = {
  GENERIC: 'STRING',
  API_KEY: 'SECRET',
  PASSWORD: 'SECRET',
  CONNECTION_STRING: 'SECRET',
  CERTIFICATE: 'MULTILINE',
  PRIVATE_KEY: 'MULTILINE',
  JSON: 'JSON',
};

const IDS = {
  user: '0190a000-0000-7000-8000-0000000000a1',
  workspace: '0190a000-0000-7000-8000-0000000000a2',
  project: '0190a000-0000-7000-8000-0000000000a3',
  environment: '0190a000-0000-7000-8000-0000000000a4',
  key: '0190a000-0000-7000-8000-0000000000a5',
  changeRequest: '0190a000-0000-7000-8000-0000000000a6',
};

const ciphertext = randomBytes(40);

/** Legacy shape: every old type, a deleted row, a version and change request items with and without a type. */
async function loadLegacyData(db: PrismaClient): Promise<void> {
  const statements = [
    `INSERT INTO users (id, email, auth_user_id, updated_at) VALUES ('${IDS.user}', 'legacy@example.test', 'test:legacy', now())`,
    `INSERT INTO workspaces (id, name, slug, updated_at) VALUES ('${IDS.workspace}', 'Legacy', 'legacy', now())`,
    `INSERT INTO projects (id, workspace_id, name, slug, updated_at, color, icon) VALUES ('${IDS.project}', '${IDS.workspace}', 'P', 'p', now(), 'slate', 'folder')`,
    `INSERT INTO environments (id, workspace_id, project_id, name, slug, kind, sort_order, updated_at, color) VALUES ('${IDS.environment}', '${IDS.workspace}', '${IDS.project}', 'Dev', 'dev', 'DEVELOPMENT', 0, now(), 'slate')`,
    `INSERT INTO encryption_keys (id, workspace_id, version, kms_provider, kms_key_ref, updated_at) VALUES ('${IDS.key}', '${IDS.workspace}', 1, 'local', 'local-legacy', now())`,
    ...LEGACY_TYPES.map(
      (type, index) =>
        `INSERT INTO secrets (id, workspace_id, project_id, environment_id, key, type, description, created_by_user_id, updated_by_user_id, updated_at, deleted_at)
         VALUES ('0190a000-0000-7000-8000-00000000010${String(index)}', '${IDS.workspace}', '${IDS.project}', '${IDS.environment}', 'K_${type}', '${type}', 'legacy ${type}', '${IDS.user}', '${IDS.user}', now(), ${type === 'PASSWORD' ? 'now()' : 'NULL'})`,
    ),
    `UPDATE secrets SET latest_version_number = 2 WHERE key = 'K_API_KEY'`,
    `INSERT INTO secret_versions (id, workspace_id, secret_id, version_number, ciphertext, iv, auth_tag, encrypted_data_key, encryption_key_id, kms_key_version, created_by_user_id)
     VALUES ('0190a000-0000-7000-8000-000000000201', '${IDS.workspace}', '0190a000-0000-7000-8000-000000000101', 1, decode('${ciphertext.toString('hex')}', 'hex'), decode('${'00'.repeat(12)}', 'hex'), decode('${'11'.repeat(16)}', 'hex'), decode('${'22'.repeat(61)}', 'hex'), '${IDS.key}', '1', '${IDS.user}')`,
    `INSERT INTO secret_versions (id, workspace_id, secret_id, version_number, ciphertext, iv, auth_tag, encrypted_data_key, encryption_key_id, kms_key_version, created_by_user_id)
     VALUES ('0190a000-0000-7000-8000-000000000202', '${IDS.workspace}', '0190a000-0000-7000-8000-000000000101', 2, decode('${ciphertext.toString('hex')}ff', 'hex'), decode('${'33'.repeat(12)}', 'hex'), decode('${'44'.repeat(16)}', 'hex'), decode('${'55'.repeat(61)}', 'hex'), '${IDS.key}', '1', '${IDS.user}')`,
    `UPDATE secrets SET current_version_id = '0190a000-0000-7000-8000-000000000202' WHERE key = 'K_API_KEY'`,
    `INSERT INTO change_requests (id, workspace_id, project_id, environment_id, title, required_approvals, requested_by_id, updated_at)
     VALUES ('${IDS.changeRequest}', '${IDS.workspace}', '${IDS.project}', '${IDS.environment}', 'Legacy change', 0, '${IDS.user}', now())`,
    `INSERT INTO change_request_items (id, workspace_id, change_request_id, operation, secret_id, secret_key, secret_type)
     VALUES ('0190a000-0000-7000-8000-000000000301', '${IDS.workspace}', '${IDS.changeRequest}', 'DELETE', '0190a000-0000-7000-8000-000000000100', 'K_GENERIC', NULL),
            ('0190a000-0000-7000-8000-000000000302', '${IDS.workspace}', '${IDS.changeRequest}', 'DELETE', '0190a000-0000-7000-8000-000000000105', 'K_PRIVATE_KEY', 'PRIVATE_KEY')`,
  ];
  for (const sql of statements) await db.$executeRawUnsafe(sql);
}

async function enumLabels(db: PrismaClient, name: string): Promise<string[]> {
  const rows = await db.$queryRawUnsafe<{ label: string }[]>(
    `SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = $1 ORDER BY e.enumsortorder`,
    name,
  );
  return rows.map((r) => r.label);
}

// Each step runs the real Prisma CLI, a few seconds apiece.
describe(`migration ${SECRETS_CRUD}`, { timeout: 120_000 }, () => {
  const before = ALL.slice(0, ALL.indexOf(SECRETS_CRUD));
  let db: PrismaClient | undefined;

  beforeAll(() => {
    expect(before.length).toBeGreaterThan(0);
    expect(ALL).toContain(HISTORY);
  });

  afterAll(async () => {
    await db?.$disconnect();
    const admin = createPrismaClient({ connectionString: baseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.$disconnect();
  });

  it('is atomic: a failure late in the script leaves the legacy schema untouched', async () => {
    await recreateDatabase();
    deploy(before);
    const legacy = createPrismaClient({ connectionString: url });
    db = legacy;
    await loadLegacyData(legacy);
    const original = readFileSync(join(MIGRATIONS_DIR, SECRETS_CRUD, 'migration.sql'), 'utf8');
    // Fail as the very last statement, after every change has run.
    const failing = original.replace(/COMMIT;\s*$/, 'SELECT 1 / 0;\nCOMMIT;\n');
    expect(failing).not.toBe(original);
    expect(() => {
      deploy([...before, SECRETS_CRUD], { name: SECRETS_CRUD, sql: failing });
    }).toThrow();
    expect(await enumLabels(legacy, 'SecretType')).toEqual([...LEGACY_TYPES]);
    expect(await enumLabels(legacy, 'SecretType_legacy')).toEqual([]);
    const columns = await legacy.$queryRawUnsafe<{ column_name: string }[]>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'secrets' AND column_name IN ('tags', 'revision')`,
    );
    expect(columns).toEqual([]);
    await legacy.$disconnect();
    db = undefined;
  });

  it('converts every legacy row without losing data', async () => {
    await recreateDatabase();
    deploy(before);
    const migrated = createPrismaClient({ connectionString: url });
    db = migrated;
    await loadLegacyData(migrated);
    const versionBefore = await migrated.$queryRawUnsafe<Record<string, unknown>[]>(
      `SELECT * FROM secret_versions ORDER BY id`,
    );

    deploy([...before, SECRETS_CRUD]);

    expect(await enumLabels(migrated, 'SecretType')).toEqual([
      'STRING',
      'SECRET',
      'BOOLEAN',
      'NUMBER',
      'JSON',
      'MULTILINE',
    ]);
    expect(await enumLabels(migrated, 'SecretType_legacy')).toEqual([]);
    const secrets = await migrated.$queryRawUnsafe<
      {
        key: string;
        type: string;
        description: string;
        tags: string[];
        revision: number;
        is_required: boolean;
        deleted: boolean;
        current_version_id: string | null;
      }[]
    >(
      `SELECT key, type::text AS type, description, tags, revision, is_required, deleted_at IS NOT NULL AS deleted, current_version_id FROM secrets ORDER BY key`,
    );
    expect(secrets).toHaveLength(LEGACY_TYPES.length);
    for (const type of LEGACY_TYPES) {
      expect(secrets.find((s) => s.key === `K_${type}`)).toMatchObject({
        type: EXPECTED[type],
        description: `legacy ${type}`,
        tags: [],
        revision: 1,
        is_required: false,
        deleted: type === 'PASSWORD',
      });
    }
    expect(secrets.find((s) => s.key === 'K_API_KEY')?.current_version_id).toBe(
      '0190a000-0000-7000-8000-000000000202',
    );
    // Versions are not touched at all.
    expect(
      await migrated.$queryRawUnsafe<Record<string, unknown>[]>(
        `SELECT * FROM secret_versions ORDER BY id`,
      ),
    ).toEqual(versionBefore);
    // An optional type that was NULL stays NULL.
    const items = await migrated.$queryRawUnsafe<
      { secret_key: string; secret_type: string | null }[]
    >(
      `SELECT secret_key, secret_type::text AS secret_type FROM change_request_items ORDER BY secret_key`,
    );
    expect(items).toEqual([
      { secret_key: 'K_GENERIC', secret_type: null },
      { secret_key: 'K_PRIVATE_KEY', secret_type: 'MULTILINE' },
    ]);
    // New rows get the new default; the helper function is gone.
    const functions = await migrated.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT count(*) AS n FROM pg_proc WHERE proname = 'envvault_map_legacy_secret_type'`,
    );
    expect(Number(functions[0]?.n)).toBe(0);
    // Every remaining migration still applies on top of the converted data.
    deploy(ALL);
    // 20261022090000_secret_version_history: provenance backfilled, bytes untouched.
    const history = await migrated.$queryRawUnsafe<
      { id: string; origin: string; change_reason: string | null; ciphertext: Buffer }[]
    >(
      `SELECT id, origin::text AS origin, change_reason, ciphertext FROM secret_versions ORDER BY version_number`,
    );
    expect(history.map((v) => [v.origin, v.change_reason])).toEqual([
      ['CREATE', null],
      ['UPDATE', null],
    ]);
    expect(history.map((v) => Buffer.from(v.ciphertext).toString('hex'))).toEqual(
      versionBefore.map((v) => Buffer.from(v.ciphertext as Uint8Array).toString('hex')),
    );
    await expect(
      migrated.$executeRawUnsafe(`UPDATE secret_versions SET origin = 'ROLLBACK'`),
    ).rejects.toThrow(/immutable/);
  });
});

const INTELLIGENCE = '20261023090000_environment_intelligence';
const HARDENING = '20261024090000_security_hardening';

/** Phase 3C shape: live and deleted variables, a rollback, audit events and a change request. */
async function loadPhase3cData(db: PrismaClient): Promise<void> {
  const v = (n: number) => `0190a000-0000-7000-8000-0000000004${String(n).padStart(2, '0')}`;
  const s = (n: number) => `0190a000-0000-7000-8000-0000000005${String(n).padStart(2, '0')}`;
  const bytes = (hex: string, n: number) => `decode('${hex.repeat(n)}', 'hex')`;
  const version = (id: string, secret: string, n: number, origin: string, from: string | null) =>
    `INSERT INTO secret_versions (id, workspace_id, secret_id, version_number, ciphertext, iv, auth_tag, encrypted_data_key, encryption_key_id, kms_key_version, origin, restored_from_version_id, created_by_user_id)
     VALUES ('${id}', '${IDS.workspace}', '${secret}', ${String(n)}, ${bytes('a1', 30 + n)}, ${bytes('b2', 12)}, ${bytes('c3', 16)}, ${bytes('d4', 61)}, '${IDS.key}', '1', '${origin}', ${from ? `'${from}'` : 'NULL'}, '${IDS.user}')`;
  const statements = [
    `INSERT INTO users (id, email, auth_user_id, updated_at) VALUES ('${IDS.user}', 'phase3c@example.test', 'test:phase3c', now())`,
    `INSERT INTO workspaces (id, name, slug, updated_at) VALUES ('${IDS.workspace}', 'Phase 3C', 'phase3c', now())`,
    `INSERT INTO projects (id, workspace_id, name, slug, updated_at, color, icon) VALUES ('${IDS.project}', '${IDS.workspace}', 'P', 'p', now(), 'slate', 'folder')`,
    `INSERT INTO environments (id, workspace_id, project_id, name, slug, kind, sort_order, updated_at, color, is_protected) VALUES ('${IDS.environment}', '${IDS.workspace}', '${IDS.project}', 'Prod', 'prod', 'PRODUCTION', 0, now(), 'slate', true)`,
    `INSERT INTO encryption_keys (id, workspace_id, version, kms_provider, kms_key_ref, updated_at) VALUES ('${IDS.key}', '${IDS.workspace}', 1, 'local', 'local-phase3c', now())`,
    `INSERT INTO secrets (id, workspace_id, project_id, environment_id, key, type, tags, is_required, revision, latest_version_number, created_by_user_id, updated_by_user_id, updated_at)
     VALUES ('${s(1)}', '${IDS.workspace}', '${IDS.project}', '${IDS.environment}', 'DATABASE_URL', 'SECRET', ARRAY['db'], true, 4, 3, '${IDS.user}', '${IDS.user}', now()),
            ('${s(2)}', '${IDS.workspace}', '${IDS.project}', '${IDS.environment}', 'LOG_LEVEL', 'STRING', ARRAY[]::text[], false, 1, 1, '${IDS.user}', '${IDS.user}', now())`,
    `INSERT INTO secrets (id, workspace_id, project_id, environment_id, key, type, latest_version_number, created_by_user_id, updated_by_user_id, updated_at, deleted_at, deleted_by_user_id)
     VALUES ('${s(3)}', '${IDS.workspace}', '${IDS.project}', '${IDS.environment}', 'OLD_TOKEN', 'SECRET', 1, '${IDS.user}', '${IDS.user}', now(), now(), '${IDS.user}')`,
    version(v(1), s(1), 1, 'CREATE', null),
    version(v(2), s(1), 2, 'UPDATE', null),
    version(v(3), s(1), 3, 'ROLLBACK', v(1)),
    version(v(4), s(2), 1, 'IMPORT', null),
    version(v(5), s(3), 1, 'CREATE', null),
    `UPDATE secrets SET current_version_id = '${v(3)}' WHERE id = '${s(1)}'`,
    `UPDATE secrets SET current_version_id = '${v(4)}' WHERE id = '${s(2)}'`,
    `UPDATE secrets SET current_version_id = '${v(5)}' WHERE id = '${s(3)}'`,
    `INSERT INTO audit_events (id, workspace_id, actor_type, actor_user_id, action, outcome, resource_type, metadata)
     VALUES ('0190a000-0000-7000-8000-000000000601', '${IDS.workspace}', 'USER', '${IDS.user}', 'secret.revealed', 'SUCCESS', 'secret', '{"key":"DATABASE_URL"}'),
            ('0190a000-0000-7000-8000-000000000602', NULL, 'SYSTEM', NULL, 'system.started', 'SUCCESS', 'system', '{}')`,
    `INSERT INTO change_requests (id, workspace_id, project_id, environment_id, title, required_approvals, requested_by_id, updated_at)
     VALUES ('${IDS.changeRequest}', '${IDS.workspace}', '${IDS.project}', '${IDS.environment}', 'Pending', 1, '${IDS.user}', now())`,
    `INSERT INTO change_request_items (id, workspace_id, change_request_id, operation, secret_id, secret_key, secret_type)
     VALUES ('0190a000-0000-7000-8000-000000000701', '${IDS.workspace}', '${IDS.changeRequest}', 'DELETE', '${s(2)}', 'LOG_LEVEL', 'STRING')`,
  ];
  for (const sql of statements) await db.$executeRawUnsafe(sql);
}

const TABLES = [
  'secrets',
  'secret_versions',
  'audit_events',
  'change_request_items',
  'environments',
  'encryption_keys',
];

async function contents(
  db: PrismaClient,
  columnsOf: Record<string, string[]>,
): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of TABLES) {
    const columns = (columnsOf[table] ?? []).map((c) => `"${c}"`).join(', ');
    out[table] = await db.$queryRawUnsafe(`SELECT ${columns} FROM "${table}" ORDER BY "id"`);
  }
  return out;
}

async function columnsOf(db: PrismaClient): Promise<Record<string, string[]>> {
  const rows = await db.$queryRawUnsafe<{ table_name: string; column_name: string }[]>(
    `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY ordinal_position`,
  );
  const map: Record<string, string[]> = {};
  for (const row of rows) (map[row.table_name] ??= []).push(row.column_name);
  return map;
}

describe(`migrations ${INTELLIGENCE} and ${HARDENING}`, { timeout: 120_000 }, () => {
  const before3d = ALL.slice(0, ALL.indexOf(INTELLIGENCE));
  let db: PrismaClient | undefined;

  beforeAll(() => {
    expect(ALL.indexOf(HARDENING)).toBe(ALL.indexOf(INTELLIGENCE) + 1);
  });

  afterAll(async () => {
    await db?.$disconnect();
    const admin = createPrismaClient({ connectionString: baseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.$disconnect();
  });

  it('are each atomic: a failure on the last statement changes nothing', async () => {
    await recreateDatabase();
    deploy(before3d);
    db = createPrismaClient({ connectionString: url });
    await loadPhase3cData(db);
    const schemaBefore = await columnsOf(db);
    for (const name of [INTELLIGENCE, HARDENING]) {
      const original = readFileSync(join(MIGRATIONS_DIR, name, 'migration.sql'), 'utf8');
      const failing = original.replace(/COMMIT;\s*$/, 'SELECT 1 / 0;\nCOMMIT;\n');
      expect(failing).not.toBe(original);
      const applied = name === INTELLIGENCE ? before3d : [...before3d, INTELLIGENCE];
      if (name === HARDENING) deploy(applied);
      const expected = await columnsOf(db);
      expect(() => {
        deploy([...applied, name], { name, sql: failing });
      }).toThrow();
      expect(await columnsOf(db)).toEqual(expected);
      if (name === INTELLIGENCE) {
        expect(expected).toEqual(schemaBefore);
        expect(await enumLabels(db, 'SecretVersionOrigin')).not.toContain('RESTORE');
        // A failed migration is recorded; clear it so the next deploy can retry.
        await db.$executeRawUnsafe(
          `DELETE FROM "_prisma_migrations" WHERE "migration_name" = '${name}'`,
        );
      } else {
        const triggers = await db.$queryRawUnsafe<{ n: bigint }[]>(
          `SELECT count(*) AS n FROM pg_trigger WHERE tgname = 'audit_seals_append_only'`,
        );
        expect(Number(triggers[0]?.n)).toBe(0);
        await expect(db.$executeRawUnsafe(`DELETE FROM audit_events`)).rejects.toThrow(
          /append-only/,
        );
        await db.$executeRawUnsafe(
          `DELETE FROM "_prisma_migrations" WHERE "migration_name" = '${name}'`,
        );
      }
    }
    await db.$disconnect();
    db = undefined;
  });

  it('keep every Phase 3C row and byte, and their constraints accept existing data', async () => {
    await recreateDatabase();
    deploy(before3d);
    db = createPrismaClient({ connectionString: url });
    await loadPhase3cData(db);
    const oldColumns = await columnsOf(db);
    const before = await contents(db, oldColumns);

    deploy([...before3d, INTELLIGENCE, HARDENING]);

    // The same columns, read after both migrations, hold the same values.
    expect(await contents(db, oldColumns)).toEqual(before);
    const added = await db.$queryRawUnsafe<{ inheritable: boolean; base: string | null }[]>(
      `SELECT s.inheritable, e.base_environment_id AS base FROM secrets s JOIN environments e ON e.id = s.environment_id`,
    );
    expect(added.every((r) => !r.inheritable && r.base === null)).toBe(true);
    expect(await enumLabels(db, 'SecretVersionOrigin')).toContain('RESTORE');
    // Recreated rollback check: the existing rollback row is still valid, an invalid one is not.
    await expect(
      db.$executeRawUnsafe(
        `INSERT INTO secret_versions (id, workspace_id, secret_id, version_number, ciphertext, iv, auth_tag, encrypted_data_key, encryption_key_id, kms_key_version, origin, created_by_user_id)
         SELECT gen_random_uuid(), workspace_id, secret_id, 9, ciphertext, iv, auth_tag, encrypted_data_key, encryption_key_id, kms_key_version, 'RESTORE', created_by_user_id FROM secret_versions LIMIT 1`,
      ),
    ).rejects.toThrow(/rollback_source_chk/);
    // Audit history stays append only; only a retention purge may delete.
    await expect(
      db.$executeRawUnsafe(`UPDATE audit_events SET outcome = 'DENIED'`),
    ).rejects.toThrow(/append-only/);
    await expect(db.$executeRawUnsafe(`DELETE FROM audit_events`)).rejects.toThrow(/append-only/);
    for (const table of [
      'audit_seals',
      'retention_policies',
      'maintenance_jobs',
      'idempotency_records',
    ]) {
      const rows = await db.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT count(*) AS n FROM "${table}"`,
      );
      expect(Number(rows[0]?.n), table).toBe(0);
    }
    // Every remaining migration (none today) still applies.
    deploy(ALL);
  });
});

const MACHINE = '20261026090000_machine_identities';
const ROLLBACK = join(PACKAGE_DIR, 'prisma', 'rollbacks', `${MACHINE}.down.sql`);

const M = {
  role: '0190a000-0000-7000-8000-0000000004a1',
  identity: '0190a000-0000-7000-8000-0000000004a2',
  disabled: '0190a000-0000-7000-8000-0000000004a3',
  legacyToken: '0190a000-0000-7000-8000-0000000004a4',
  oidc: '0190a000-0000-7000-8000-0000000004a5',
  grant: '0190a000-0000-7000-8000-0000000004a6',
  otherProject: '0190a000-0000-7000-8000-0000000004a7',
  otherEnvironment: '0190a000-0000-7000-8000-0000000004a8',
};

/** What a shared database may hold from Phase 1 placeholders: identities, a grant, credentials. */
async function loadPlaceholderIdentities(db: PrismaClient): Promise<void> {
  const statements = [
    `INSERT INTO users (id, email, auth_user_id, updated_at) VALUES ('${IDS.user}', 'legacy@example.test', 'test:legacy', now())`,
    `INSERT INTO workspaces (id, name, slug, updated_at) VALUES ('${IDS.workspace}', 'Legacy', 'legacy', now())`,
    `INSERT INTO projects (id, workspace_id, name, slug, updated_at, color, icon) VALUES ('${IDS.project}', '${IDS.workspace}', 'P', 'p', now(), 'slate', 'folder'), ('${M.otherProject}', '${IDS.workspace}', 'Q', 'q', now(), 'slate', 'folder')`,
    `INSERT INTO environments (id, workspace_id, project_id, name, slug, kind, sort_order, updated_at, color) VALUES ('${IDS.environment}', '${IDS.workspace}', '${IDS.project}', 'Dev', 'dev', 'DEVELOPMENT', 0, now(), 'slate'), ('${M.otherEnvironment}', '${IDS.workspace}', '${M.otherProject}', 'Dev', 'dev', 'DEVELOPMENT', 0, now(), 'slate')`,
    `INSERT INTO roles (id, workspace_id, key, name, scope, is_system, updated_at) VALUES ('${M.role}', '${IDS.workspace}', 'environment-reader', 'Secret reader', 'ENVIRONMENT', true, now())`,
    `INSERT INTO service_identities (id, workspace_id, project_id, name, created_by_id, updated_at) VALUES ('${M.identity}', '${IDS.workspace}', '${IDS.project}', 'ci-deployer', '${IDS.user}', now())`,
    `INSERT INTO service_identities (id, workspace_id, project_id, name, status, updated_at) VALUES ('${M.disabled}', '${IDS.workspace}', '${IDS.project}', 'old-bot', 'DISABLED', now())`,
    `INSERT INTO access_policies (id, workspace_id, project_id, environment_id, service_identity_id, role_id, updated_at) VALUES ('${M.grant}', '${IDS.workspace}', '${IDS.project}', '${IDS.environment}', '${M.identity}', '${M.role}', now())`,
    `INSERT INTO service_credentials (id, workspace_id, service_identity_id, type, name, token_prefix, secret_hash, hash_algorithm, expires_at, updated_at)
     VALUES ('${M.legacyToken}', '${IDS.workspace}', '${M.identity}', 'API_TOKEN', 'legacy', 'evt_legacy', decode('${'ab'.repeat(32)}', 'hex'), 'sha256', now() + interval '30 days', now())`,
    `INSERT INTO service_credentials (id, workspace_id, service_identity_id, type, name, oidc_issuer, oidc_subject, updated_at)
     VALUES ('${M.oidc}', '${IDS.workspace}', '${M.identity}', 'OIDC_FEDERATION', 'gha', 'https://token.actions.githubusercontent.com', 'repo:acme/app:ref:refs/heads/main', now())`,
  ];
  for (const sql of statements) await db.$executeRawUnsafe(sql);
}

describe(`migration ${MACHINE}`, { timeout: 180_000 }, () => {
  const before = ALL.slice(0, ALL.indexOf(MACHINE));
  let db: PrismaClient | undefined;

  afterAll(async () => {
    await db?.$disconnect();
    const admin = createPrismaClient({ connectionString: baseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.$disconnect();
  });

  async function fresh(): Promise<PrismaClient> {
    await db?.$disconnect();
    await recreateDatabase();
    deploy(before);
    db = createPrismaClient({ connectionString: url });
    await loadPlaceholderIdentities(db);
    return db;
  }

  it('keeps placeholder identities and grants, and revokes tokens it cannot verify', async () => {
    const client = await fresh();
    const columns = await columnsOf(client);
    const identitiesBefore = await client.$queryRawUnsafe(
      `SELECT ${(columns.service_identities ?? []).map((c) => `"${c}"`).join(', ')} FROM service_identities ORDER BY id`,
    );
    const grantsBefore = await client.$queryRawUnsafe(`SELECT * FROM access_policies ORDER BY id`);

    deploy([...before, MACHINE]);

    expect(
      await client.$queryRawUnsafe(
        `SELECT ${(columns.service_identities ?? []).map((c) => `"${c}"`).join(', ')} FROM service_identities ORDER BY id`,
      ),
    ).toEqual(identitiesBefore);
    expect(await client.$queryRawUnsafe(`SELECT * FROM access_policies ORDER BY id`)).toEqual(
      grantsBefore,
    );
    const disabled = await client.$queryRawUnsafe<{ disabled_at: Date | null }[]>(
      `SELECT disabled_at FROM service_identities WHERE id = '${M.disabled}'`,
    );
    expect(disabled[0]?.disabled_at).not.toBeNull();
    const credentials = await client.$queryRawUnsafe<
      {
        id: string;
        revoked_at: Date | null;
        revocation_reason: string | null;
        secret_hash: Buffer | null;
        scopes: string[];
      }[]
    >(
      `SELECT id, revoked_at, revocation_reason, secret_hash, scopes FROM service_credentials ORDER BY id`,
    );
    const legacy = credentials.find((c) => c.id === M.legacyToken);
    expect(legacy?.revoked_at).not.toBeNull();
    expect(legacy?.revocation_reason).toBe('Superseded by the Phase 4B credential format');
    expect(Buffer.from(legacy?.secret_hash ?? []).toString('hex')).toBe('ab'.repeat(32));
    expect(credentials.find((c) => c.id === M.oidc)?.revoked_at).toBeNull();
    // A legacy token cannot be made usable again without a keyed digest.
    await expect(
      client.$executeRawUnsafe(
        `UPDATE service_credentials SET revoked_at = NULL, revocation_reason = NULL WHERE id = '${M.legacyToken}'`,
      ),
    ).rejects.toThrow(/service_credentials_digest_chk/);
    const neonAuth = await client.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = 'neon_auth'`,
    );
    expect(Number(neonAuth[0]?.n)).toBe(0);
  });

  it('stops without changing anything when an identity has no project', async () => {
    const client = await fresh();
    await client.$executeRawUnsafe(
      `INSERT INTO service_identities (id, workspace_id, name, updated_at) VALUES ('0190a000-0000-7000-8000-0000000004b1', '${IDS.workspace}', 'orphan', now())`,
    );
    const schema = await columnsOf(client);
    expect(() => {
      deploy([...before, MACHINE]);
    }).toThrow();
    expect(await columnsOf(client)).toEqual(schema);
  });

  it('refuses a grant to another project instead of carrying it over', async () => {
    const client = await fresh();
    await client.$executeRawUnsafe(
      `INSERT INTO access_policies (id, workspace_id, project_id, environment_id, service_identity_id, role_id, updated_at) VALUES ('0190a000-0000-7000-8000-0000000004c1', '${IDS.workspace}', '${M.otherProject}', '${M.otherEnvironment}', '${M.identity}', '${M.role}', now())`,
    );
    const schema = await columnsOf(client);
    expect(() => {
      deploy([...before, MACHINE]);
    }).toThrow();
    expect(await columnsOf(client)).toEqual(schema);
  });

  it('has a rollback script that restores the previous schema and allows reapplying', async () => {
    const client = await fresh();
    const schema = await columnsOf(client);
    deploy([...before, MACHINE]);
    // psql (libpq) does not understand Prisma's ?schema= parameter.
    execSync(
      `psql ${JSON.stringify(url.split('?')[0] ?? url)} -v ON_ERROR_STOP=1 -q -f ${JSON.stringify(ROLLBACK)}`,
      {
        stdio: 'pipe',
      },
    );
    expect(await columnsOf(client)).toEqual(schema);
    const grants = await client.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT count(*) AS n FROM access_policies WHERE service_identity_id = '${M.identity}'`,
    );
    expect(Number(grants[0]?.n)).toBe(1);
    deploy([...before, MACHINE]);
    const tables = await client.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT count(*) AS n FROM information_schema.tables WHERE table_name = 'machine_access_tokens'`,
    );
    expect(Number(tables[0]?.n)).toBe(1);
  });
});

const STATUSES = '20261029090000_integration_sync_statuses';
const AUTOMATION = '20261029090100_integration_automation';
const AUTOMATION_ROLLBACK = join(PACKAGE_DIR, 'prisma', 'rollbacks', `${AUTOMATION}.down.sql`);
const P = {
  user: '0190c000-0000-7000-8000-0000000000a1',
  workspace: '0190c000-0000-7000-8000-0000000000a2',
  project: '0190c000-0000-7000-8000-0000000000a3',
  environment: '0190c000-0000-7000-8000-0000000000a4',
  key: '0190c000-0000-7000-8000-0000000000a5',
  connection: '0190c000-0000-7000-8000-0000000000a6',
  mapping: '0190c000-0000-7000-8000-0000000000a7',
  managed: '0190c000-0000-7000-8000-0000000000a8',
  finished: '0190c000-0000-7000-8000-0000000000b1',
  partial: '0190c000-0000-7000-8000-0000000000b2',
  stuck: '0190c000-0000-7000-8000-0000000000b3',
  notification: '0190c000-0000-7000-8000-0000000000c1',
};

/** What Phase 5B leaves behind: a connection, a mapping, finished jobs and one stuck mid run. */
async function load5bData(db: PrismaClient): Promise<void> {
  const job = (id: string, status: string, code: string | null, summary: string) =>
    `INSERT INTO integration_sync_jobs (id, workspace_id, project_id, integration_connection_id, environment_id,
       mapping_id, status, trigger, attempt, started_at, finished_at, error_code, requested_by_id, plan_hash, summary, updated_at)
     VALUES ('${id}', '${P.workspace}', '${P.project}', '${P.connection}', '${P.environment}', '${P.mapping}', '${status}',
       'MANUAL', 1, now() - interval '1 hour', ${status === 'RUNNING' ? 'NULL' : 'now()'}, ${code ? `'${code}'` : 'NULL'},
       '${P.user}', '${'a'.repeat(64)}', '${summary}', now())`;
  const statements = [
    `INSERT INTO users (id, email, auth_user_id, updated_at) VALUES ('${P.user}', 'fivebee@example.test', 'auth-5b', now())`,
    `INSERT INTO workspaces (id, name, slug, updated_at) VALUES ('${P.workspace}', 'Five B', 'five-b', now())`,
    `INSERT INTO projects (id, workspace_id, name, slug, updated_at, color, icon) VALUES ('${P.project}', '${P.workspace}', 'Site', 'site', now(), 'slate', 'box')`,
    `INSERT INTO environments (id, workspace_id, project_id, name, slug, kind, sort_order, updated_at, color) VALUES ('${P.environment}', '${P.workspace}', '${P.project}', 'Development', 'development', 'DEVELOPMENT', 0, now(), 'slate')`,
    `INSERT INTO encryption_keys (id, workspace_id, version, kms_provider, kms_key_ref, updated_at) VALUES ('${P.key}', '${P.workspace}', 1, 'local', 'local-5b', now())`,
    `INSERT INTO integration_connections (id, workspace_id, project_id, provider, name, status, config, external_account_id,
       credential_ciphertext, credential_iv, credential_auth_tag, credential_encrypted_data_key, credential_algorithm,
       credential_envelope_version, credential_kms_key_version, encryption_key_id, last_synced_at, created_by_id, updated_at)
     VALUES ('${P.connection}', '${P.workspace}', '${P.project}', 'VERCEL', 'Vercel', 'ACTIVE', '{"teamId":"team_a"}', 'team_a',
       '\\x0102', '\\x0304', '\\x0506', '\\x0708', 'AES_256_GCM', 1, 1, '${P.key}', now(), '${P.user}', now())`,
    `INSERT INTO integration_environment_mappings (id, workspace_id, project_id, integration_connection_id, environment_id, target, last_synced_at, updated_at)
     VALUES ('${P.mapping}', '${P.workspace}', '${P.project}', '${P.connection}', '${P.environment}', 'PREVIEW', now(), now())`,
    `INSERT INTO integration_managed_variables (id, workspace_id, mapping_id, key, provider_variable_id, provider_updated_at, updated_at)
     VALUES ('${P.managed}', '${P.workspace}', '${P.mapping}', 'API_KEY', 'env_1', 1700000000000, now())`,
    job(P.finished, 'SUCCEEDED', null, '{"counts":{"written":2}}'),
    job(P.partial, 'PARTIAL', 'PROVIDER_REJECTED', '{"counts":{"written":1,"failed":1}}'),
    job(P.stuck, 'RUNNING', null, '{}'),
    `INSERT INTO notifications (id, recipient_id, workspace_id, type, title) VALUES ('${P.notification}', '${P.user}', '${P.workspace}', 'invitation.received', 'Hello')`,
  ];
  for (const sql of statements) await db.$executeRawUnsafe(sql);
}

describe(`migration ${AUTOMATION}`, { timeout: 180_000 }, () => {
  const before = ALL.slice(0, ALL.indexOf(STATUSES));
  const through = [...before, STATUSES, AUTOMATION];
  let db: PrismaClient | undefined;

  afterAll(async () => {
    await db?.$disconnect();
    const admin = createPrismaClient({ connectionString: baseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.$disconnect();
  });

  async function fresh(): Promise<PrismaClient> {
    await db?.$disconnect();
    await recreateDatabase();
    deploy(before);
    db = createPrismaClient({ connectionString: url });
    await load5bData(db);
    return db;
  }

  const count = async (client: PrismaClient, table: string) =>
    Number(
      (await client.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM ${table}`))[0]?.n,
    );

  it('keeps every 5B record and retires the job no process owns', async () => {
    const client = await fresh();
    const credential = await client.$queryRawUnsafe<{ credential_ciphertext: Buffer }[]>(
      `SELECT credential_ciphertext FROM integration_connections`,
    );
    deploy(through);

    const jobs = await client.$queryRawUnsafe<
      { id: string; status: string; error_code: string | null; summary: unknown }[]
    >(
      `SELECT id, status::text AS status, error_code, summary FROM integration_sync_jobs ORDER BY id`,
    );
    expect(jobs.map((j) => [j.id, j.status, j.error_code])).toEqual([
      [P.finished, 'SUCCEEDED', null],
      [P.partial, 'PARTIAL', 'PROVIDER_REJECTED'],
      [P.stuck, 'FAILED', 'STALE'],
    ]);
    expect(jobs[0]?.summary).toEqual({ counts: { written: 2 } });

    const attempts = await client.$queryRawUnsafe<
      { sync_job_id: string; number: number; status: string; counts: unknown }[]
    >(
      `SELECT sync_job_id, number, status::text AS status, counts FROM integration_sync_attempts ORDER BY sync_job_id`,
    );
    expect(attempts.map((a) => [a.sync_job_id, a.number, a.status])).toEqual([
      [P.finished, 1, 'SUCCEEDED'],
      [P.partial, 1, 'PARTIAL'],
      [P.stuck, 1, 'FAILED'],
    ]);
    expect(attempts[1]?.counts).toEqual({ written: 1, failed: 1 });

    const connections = await client.$queryRawUnsafe<
      { health_status: string; status: string; credential_ciphertext: Buffer }[]
    >(`SELECT health_status::text AS health_status, status::text AS status, credential_ciphertext
       FROM integration_connections`);
    // Nothing has checked this connection under the new model, so it cannot claim to be healthy.
    expect(connections[0]).toMatchObject({ health_status: 'UNKNOWN', status: 'ACTIVE' });
    expect(connections[0]?.credential_ciphertext).toEqual(credential[0]?.credential_ciphertext);
    expect(await count(client, 'integration_environment_mappings')).toBe(1);
    expect(await count(client, 'integration_managed_variables')).toBe(1);
    expect(await count(client, 'notifications')).toBe(1);
    expect(await count(client, 'integration_automation_rules')).toBe(0);
  });

  it('is atomic: a failure late in the script changes nothing', async () => {
    const client = await fresh();
    deploy([...before, STATUSES]);
    const schema = await columnsOf(client);
    const original = readFileSync(join(MIGRATIONS_DIR, AUTOMATION, 'migration.sql'), 'utf8');
    const failing = original.replace(/COMMIT;\s*$/, 'SELECT 1 / 0;\nCOMMIT;\n');
    expect(() => {
      deploy(through, { name: AUTOMATION, sql: failing });
    }).toThrow();
    expect(await columnsOf(client)).toEqual(schema);
    const stuck = await client.$queryRawUnsafe<{ status: string }[]>(
      `SELECT status::text AS status FROM integration_sync_jobs WHERE id = '${P.stuck}'`,
    );
    expect(stuck[0]?.status).toBe('RUNNING');
  });

  it('has a rollback script that restores the 5B schema and allows reapplying', async () => {
    const client = await fresh();
    deploy([...before, STATUSES]);
    const schema = await columnsOf(client);
    deploy(through);
    execSync(
      `psql ${JSON.stringify(url.split('?')[0] ?? url)} -v ON_ERROR_STOP=1 -q -f ${JSON.stringify(AUTOMATION_ROLLBACK)}`,
      { stdio: 'pipe' },
    );
    expect(await columnsOf(client)).toEqual(schema);
    expect(await count(client, 'integration_sync_jobs')).toBe(3);
    expect(await count(client, 'integration_managed_variables')).toBe(1);
    await client.$executeRawUnsafe(
      `DELETE FROM _prisma_migrations WHERE migration_name = '${AUTOMATION}'`,
    );
    deploy(through);
    expect(await count(client, 'integration_sync_attempts')).toBe(3);
  });
});

const STATES = '20261207090000_change_request_states';
const COLLABORATION = '20261207090100_approvals_collaboration';
const COLLABORATION_ROLLBACK = join(
  PACKAGE_DIR,
  'prisma',
  'rollbacks',
  `${COLLABORATION}.down.sql`,
);
const C = {
  user: '0190d000-0000-7000-8000-0000000000a1',
  reviewer: '0190d000-0000-7000-8000-0000000000a2',
  workspace: '0190d000-0000-7000-8000-0000000000a3',
  project: '0190d000-0000-7000-8000-0000000000a4',
  environment: '0190d000-0000-7000-8000-0000000000a5',
  key: '0190d000-0000-7000-8000-0000000000a6',
  secret: '0190d000-0000-7000-8000-0000000000a7',
  open: '0190d000-0000-7000-8000-0000000000b1',
  applied: '0190d000-0000-7000-8000-0000000000b2',
  rejected: '0190d000-0000-7000-8000-0000000000b3',
  item: '0190d000-0000-7000-8000-0000000000c1',
  approval: '0190d000-0000-7000-8000-0000000000c2',
};

/** What Phase 5C leaves behind: requests in each old state, an item and a decision. */
async function load5cData(db: PrismaClient): Promise<void> {
  const request = (id: string, status: string, extra = '') =>
    `INSERT INTO change_requests (id, workspace_id, project_id, environment_id, title, status, required_approvals, requested_by_id, updated_at${extra ? ', applied_by_id, applied_at' : ''})
     VALUES ('${id}', '${C.workspace}', '${C.project}', '${C.environment}', 'Five C ${status}', '${status}', 1, '${C.user}', now()${extra})`;
  const statements = [
    `INSERT INTO users (id, email, auth_user_id, updated_at) VALUES ('${C.user}', 'fivecee@example.test', 'auth-5c', now()), ('${C.reviewer}', 'fivecee-reviewer@example.test', 'auth-5c-reviewer', now())`,
    `INSERT INTO workspaces (id, name, slug, updated_at) VALUES ('${C.workspace}', 'Five C', 'five-c', now())`,
    `INSERT INTO projects (id, workspace_id, name, slug, updated_at, color, icon) VALUES ('${C.project}', '${C.workspace}', 'Site', 'site', now(), 'slate', 'box')`,
    `INSERT INTO environments (id, workspace_id, project_id, name, slug, kind, sort_order, updated_at, color) VALUES ('${C.environment}', '${C.workspace}', '${C.project}', 'Development', 'development', 'DEVELOPMENT', 0, now(), 'slate')`,
    `INSERT INTO encryption_keys (id, workspace_id, version, kms_provider, kms_key_ref, updated_at) VALUES ('${C.key}', '${C.workspace}', 1, 'local', 'local-5c', now())`,
    `INSERT INTO secrets (id, workspace_id, project_id, environment_id, key, type, created_by_user_id, updated_by_user_id, updated_at)
     VALUES ('${C.secret}', '${C.workspace}', '${C.project}', '${C.environment}', 'API_KEY', 'SECRET', '${C.user}', '${C.user}', now())`,
    request(C.open, 'OPEN'),
    request(C.applied, 'APPLIED', `, '${C.reviewer}', now()`),
    request(C.rejected, 'REJECTED'),
    `INSERT INTO change_request_items (id, workspace_id, change_request_id, operation, secret_id, secret_key, secret_type)
     VALUES ('${C.item}', '${C.workspace}', '${C.open}', 'DELETE', '${C.secret}', 'API_KEY', 'SECRET')`,
    `INSERT INTO change_approvals (id, workspace_id, change_request_id, reviewer_id, decision)
     VALUES ('${C.approval}', '${C.workspace}', '${C.open}', '${C.reviewer}', 'APPROVED')`,
  ];
  for (const sql of statements) await db.$executeRawUnsafe(sql);
}

describe(`migrations ${STATES} and ${COLLABORATION}`, { timeout: 180_000 }, () => {
  const before = ALL.slice(0, ALL.indexOf(STATES));
  const through = [...before, STATES, COLLABORATION];
  let db: PrismaClient | undefined;

  afterAll(async () => {
    await db?.$disconnect();
    const admin = createPrismaClient({ connectionString: baseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.$disconnect();
  });

  async function fresh(): Promise<PrismaClient> {
    await db?.$disconnect();
    await recreateDatabase();
    deploy(before);
    db = createPrismaClient({ connectionString: url });
    await load5cData(db);
    return db;
  }

  const requests = (client: PrismaClient) =>
    client.$queryRawUnsafe<{ id: string; status: string }[]>(
      `SELECT id, status::text AS status FROM change_requests ORDER BY id`,
    );
  const count = async (client: PrismaClient, table: string) =>
    Number(
      (await client.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM ${table}`))[0]?.n,
    );

  it('keeps every 5C request, item and decision, and no request changes state', async () => {
    const client = await fresh();
    deploy(through);

    expect((await requests(client)).map((r) => [r.id, r.status])).toEqual([
      [C.open, 'PENDING_REVIEW'],
      [C.applied, 'APPLIED'],
      [C.rejected, 'REJECTED'],
    ]);
    const filled = await client.$queryRawUnsafe<
      { kind: string; revision: number; proposal_digest: string | null }[]
    >(`SELECT kind::text AS kind, revision, proposal_digest FROM change_requests`);
    expect(new Set(filled.map((r) => `${r.kind}:${String(r.revision)}`))).toEqual(
      new Set(['SECRET_CHANGE:1']),
    );
    expect(filled.every((r) => r.proposal_digest === null)).toBe(true);
    expect(await count(client, 'change_request_items')).toBe(1);
    const approvals = await client.$queryRawUnsafe<{ id: string; revision: number }[]>(
      `SELECT id, revision FROM change_approvals`,
    );
    expect(approvals).toEqual([{ id: C.approval, revision: 1 }]);
    expect(await count(client, 'secrets')).toBe(1);
    for (const table of ['change_request_comments', 'temporary_access_grants', 'secret_shares']) {
      expect(await count(client, table)).toBe(0);
    }
  });

  it('is atomic: a failure late in the script changes nothing', async () => {
    const client = await fresh();
    deploy([...before, STATES]);
    const schema = await columnsOf(client);
    const original = readFileSync(join(MIGRATIONS_DIR, COLLABORATION, 'migration.sql'), 'utf8');
    const failing = original.replace(/COMMIT;\s*$/, 'SELECT 1 / 0;\nCOMMIT;\n');
    expect(failing).not.toBe(original);
    expect(() => {
      deploy(through, { name: COLLABORATION, sql: failing });
    }).toThrow();
    expect(await columnsOf(client)).toEqual(schema);
    expect(await count(client, 'change_approvals')).toBe(1);
  });

  it('has a rollback script that restores the 5C schema and allows reapplying', async () => {
    const client = await fresh();
    const schema = await columnsOf(client);
    deploy(through);
    execSync(
      `psql ${JSON.stringify(url.split('?')[0] ?? url)} -v ON_ERROR_STOP=1 -q -f ${JSON.stringify(COLLABORATION_ROLLBACK)}`,
      { stdio: 'pipe' },
    );
    expect(await columnsOf(client)).toEqual(schema);
    expect((await requests(client)).map((r) => [r.id, r.status])).toEqual([
      [C.open, 'OPEN'],
      [C.applied, 'APPLIED'],
      [C.rejected, 'REJECTED'],
    ]);
    expect(await count(client, 'change_request_items')).toBe(1);
    expect(await count(client, 'change_approvals')).toBe(1);
    await client.$executeRawUnsafe(
      `DELETE FROM _prisma_migrations WHERE migration_name IN ('${STATES}', '${COLLABORATION}')`,
    );
    deploy(through);
    expect((await requests(client))[0]?.status).toBe('PENDING_REVIEW');
  });
});

const ROTATION_KIND = '20261208090000_rotation_change_request_kind';
const LIFECYCLE = '20261208090100_secret_lifecycle_monitoring';
const LIFECYCLE_ROLLBACK = join(PACKAGE_DIR, 'prisma', 'rollbacks', `${LIFECYCLE}.down.sql`);
const SIX = {
  user: '0190e000-0000-7000-8000-0000000000a1',
  workspace: '0190e000-0000-7000-8000-0000000000a2',
  project: '0190e000-0000-7000-8000-0000000000a3',
  environment: '0190e000-0000-7000-8000-0000000000a4',
  key: '0190e000-0000-7000-8000-0000000000a5',
  secret: '0190e000-0000-7000-8000-0000000000a6',
  version: '0190e000-0000-7000-8000-0000000000a7',
  policy: '0190e000-0000-7000-8000-0000000000a8',
  request: '0190e000-0000-7000-8000-0000000000a9',
};
const NEXT_ROTATION = '2027-01-15T00:00:00.000Z';

/** What Phase 6 leaves behind: a secret with a version, an old style rotation reminder and an open request. */
async function loadPhase6Data(db: PrismaClient): Promise<void> {
  const statements = [
    `INSERT INTO users (id, email, auth_user_id, updated_at) VALUES ('${SIX.user}', 'six@example.test', 'auth-6', now())`,
    `INSERT INTO workspaces (id, name, slug, updated_at) VALUES ('${SIX.workspace}', 'Six', 'six', now())`,
    `INSERT INTO projects (id, workspace_id, name, slug, updated_at, color, icon) VALUES ('${SIX.project}', '${SIX.workspace}', 'Site', 'site', now(), 'slate', 'box')`,
    `INSERT INTO environments (id, workspace_id, project_id, name, slug, kind, sort_order, updated_at, color) VALUES ('${SIX.environment}', '${SIX.workspace}', '${SIX.project}', 'Development', 'development', 'DEVELOPMENT', 0, now(), 'slate')`,
    `INSERT INTO encryption_keys (id, workspace_id, version, kms_provider, kms_key_ref, updated_at) VALUES ('${SIX.key}', '${SIX.workspace}', 1, 'local', 'local-6', now())`,
    `INSERT INTO secrets (id, workspace_id, project_id, environment_id, key, type, created_by_user_id, updated_by_user_id, updated_at)
     VALUES ('${SIX.secret}', '${SIX.workspace}', '${SIX.project}', '${SIX.environment}', 'API_KEY', 'SECRET', '${SIX.user}', '${SIX.user}', now())`,
    `UPDATE secrets SET latest_version_number = 1 WHERE id = '${SIX.secret}'`,
    `INSERT INTO secret_versions (id, workspace_id, secret_id, version_number, ciphertext, iv, auth_tag, encrypted_data_key, encryption_key_id, kms_key_version, created_by_user_id)
     VALUES ('${SIX.version}', '${SIX.workspace}', '${SIX.secret}', 1, decode('${ciphertext.toString('hex')}', 'hex'), decode('${'00'.repeat(12)}', 'hex'), decode('${'11'.repeat(16)}', 'hex'), decode('${'22'.repeat(61)}', 'hex'), '${SIX.key}', '1', '${SIX.user}')`,
    `UPDATE secrets SET current_version_id = '${SIX.version}' WHERE id = '${SIX.secret}'`,
    `INSERT INTO secret_rotation_policies (id, workspace_id, secret_id, interval_days, next_rotation_at, created_by_id, updated_at)
     VALUES ('${SIX.policy}', '${SIX.workspace}', '${SIX.secret}', 90, '${NEXT_ROTATION}', '${SIX.user}', now())`,
    `INSERT INTO change_requests (id, workspace_id, project_id, environment_id, title, status, required_approvals, requested_by_id, updated_at)
     VALUES ('${SIX.request}', '${SIX.workspace}', '${SIX.project}', '${SIX.environment}', 'Open in six', 'PENDING_REVIEW', 1, '${SIX.user}', now())`,
  ];
  for (const sql of statements) await db.$executeRawUnsafe(sql);
}

describe(`migrations ${ROTATION_KIND} and ${LIFECYCLE}`, { timeout: 180_000 }, () => {
  const before = ALL.slice(0, ALL.indexOf(ROTATION_KIND));
  const through = [...before, ROTATION_KIND, LIFECYCLE];
  let db: PrismaClient | undefined;

  afterAll(async () => {
    await db?.$disconnect();
    const admin = createPrismaClient({ connectionString: baseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.$disconnect();
  });

  async function fresh(): Promise<PrismaClient> {
    await db?.$disconnect();
    await recreateDatabase();
    deploy(before);
    db = createPrismaClient({ connectionString: url });
    await loadPhase6Data(db);
    return db;
  }

  const policies = (client: PrismaClient) =>
    client.$queryRawUnsafe<Record<string, unknown>[]>(
      `SELECT * FROM secret_rotation_policies ORDER BY id`,
    );
  const count = async (client: PrismaClient, table: string) =>
    Number(
      (await client.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM ${table}`))[0]?.n,
    );

  it('run one directly after the other, the enum value first', () => {
    const at = ALL.indexOf(ROTATION_KIND);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(ALL[at + 1]).toBe(LIFECYCLE);
  });

  it('keep every Phase 6 row and give the old reminder no automation and no invented expiry', async () => {
    const client = await fresh();
    deploy(through);

    const [policy] = await policies(client);
    expect(policy).toMatchObject({
      id: SIX.policy,
      interval_days: 90,
      auto_rotate: false,
      require_approval: false,
      mode: 'MANUAL',
      provider: null,
      expires_at: null,
      expiry_source: null,
      external_credential_id: null,
      paused_at: null,
      warning_days: [],
    });
    const kept = await client.$queryRawUnsafe<{ same: boolean }[]>(
      `SELECT next_rotation_at = '${NEXT_ROTATION}'::timestamptz AS same FROM secret_rotation_policies`,
    );
    expect(kept).toEqual([{ same: true }]);
    const versions = await client.$queryRawUnsafe<{ id: string; ciphertext: Uint8Array }[]>(
      `SELECT id, ciphertext FROM secret_versions`,
    );
    expect(versions).toHaveLength(1);
    expect(Buffer.from(versions[0]?.ciphertext ?? []).equals(ciphertext)).toBe(true);
    const requests = await client.$queryRawUnsafe<{ status: string; kind: string }[]>(
      `SELECT status::text AS status, kind::text AS kind FROM change_requests`,
    );
    expect(requests).toEqual([{ status: 'PENDING_REVIEW', kind: 'SECRET_CHANGE' }]);
    for (const table of [
      'credential_rotations',
      'credential_rotation_attempts',
      'security_alerts',
      'security_detection_rules',
      'environment_lifecycle_defaults',
    ]) {
      expect(await count(client, table)).toBe(0);
    }
    expect(await enumLabels(client, 'ChangeRequestKind')).toContain('SECRET_ROTATION');
  });

  it('is atomic: a failure late in the script changes nothing', async () => {
    const client = await fresh();
    deploy([...before, ROTATION_KIND]);
    const schema = await columnsOf(client);
    const original = readFileSync(join(MIGRATIONS_DIR, LIFECYCLE, 'migration.sql'), 'utf8');
    const failing = original.replace(/COMMIT;\s*$/, 'SELECT 1 / 0;\nCOMMIT;\n');
    expect(failing).not.toBe(original);
    expect(() => {
      deploy(through, { name: LIFECYCLE, sql: failing });
    }).toThrow();
    expect(await columnsOf(client)).toEqual(schema);
    expect(await count(client, 'secret_rotation_policies')).toBe(1);
  });

  it('has a rollback script that restores the Phase 6 schema and allows reapplying', async () => {
    const client = await fresh();
    const schema = await columnsOf(client);
    deploy(through);
    await client.$executeRawUnsafe(
      `INSERT INTO credential_rotations (id, workspace_id, project_id, environment_id, secret_id, trigger, mode, updated_at)
       VALUES (gen_random_uuid(), '${SIX.workspace}', '${SIX.project}', '${SIX.environment}', '${SIX.secret}', 'MANUAL', 'MANUAL', now())`,
    );
    execSync(
      `psql ${JSON.stringify(url.split('?')[0] ?? url)} -v ON_ERROR_STOP=1 -q -f ${JSON.stringify(LIFECYCLE_ROLLBACK)}`,
      { stdio: 'pipe' },
    );
    expect(await columnsOf(client)).toEqual(schema);
    const [policy] = await policies(client);
    expect(policy).toMatchObject({ id: SIX.policy, interval_days: 90, is_enabled: true });
    expect(await count(client, 'secret_versions')).toBe(1);
    expect(await count(client, 'change_requests')).toBe(1);
    await client.$executeRawUnsafe(
      `DELETE FROM _prisma_migrations WHERE migration_name IN ('${ROTATION_KIND}', '${LIFECYCLE}')`,
    );
    deploy(through);
    expect(await count(client, 'credential_rotations')).toBe(0);
    expect((await policies(client))[0]).toMatchObject({ auto_rotate: false, mode: 'MANUAL' });
  });
});

const WORKSPACE_KEYS = '20261209090000_workspace_keys';
const WORKSPACE_KEYS_ROLLBACK = join(
  PACKAGE_DIR,
  'prisma',
  'rollbacks',
  `${WORKSPACE_KEYS}.down.sql`,
);
const KEK_ROW = '0190e000-0000-7000-8000-0000000000b1';

describe(`migration ${WORKSPACE_KEYS}`, { timeout: 180_000 }, () => {
  const phase6 = ALL.slice(0, ALL.indexOf(ROTATION_KIND));
  const before = ALL.slice(0, ALL.indexOf(WORKSPACE_KEYS));
  const through = [...before, WORKSPACE_KEYS];
  let db: PrismaClient | undefined;

  afterAll(async () => {
    await db?.$disconnect();
    const admin = createPrismaClient({ connectionString: baseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.$disconnect();
  });

  /** A database on the Phase 7 schema holding a secret wrapped by the local keyring. */
  async function fresh(): Promise<PrismaClient> {
    await db?.$disconnect();
    await recreateDatabase();
    deploy(phase6);
    db = createPrismaClient({ connectionString: url });
    await loadPhase6Data(db);
    deploy(before);
    return db;
  }

  const keys = (client: PrismaClient) =>
    client.$queryRawUnsafe<Record<string, unknown>[]>(
      `SELECT * FROM encryption_keys ORDER BY version`,
    );
  const run = (file: string) =>
    execSync(
      `psql ${JSON.stringify(url.split('?')[0] ?? url)} -v ON_ERROR_STOP=1 -q -f ${JSON.stringify(file)}`,
      { stdio: 'pipe' },
    );
  const addWorkspaceKey = (client: PrismaClient) =>
    client.$executeRawUnsafe(
      `INSERT INTO encryption_keys (id, workspace_id, version, kms_provider, kms_key_ref, status, updated_at, key_version, wrapped_key, root_provider, root_key_ref, root_key_version)
       VALUES ('${KEK_ROW}', '${SIX.workspace}', 2, 'kek', '${KEK_ROW}', 'DECRYPT_ONLY', now(), 1, decode('${'33'.repeat(64)}', 'hex'), 'openbao', 'transit/envvault', 1)`,
    );

  it('leaves existing keys and everything they protect as they were', async () => {
    const client = await fresh();
    const [keyBefore] = await keys(client);
    const versionBefore = await client.$queryRawUnsafe<Record<string, unknown>[]>(
      `SELECT * FROM secret_versions`,
    );
    deploy(through);
    const [keyAfter] = await keys(client);
    expect(keyAfter).toMatchObject({
      ...keyBefore,
      key_version: null,
      wrapped_key: null,
      root_provider: null,
      root_key_ref: null,
      root_key_version: null,
      previous_wrapped_key: null,
      verified_at: null,
    });
    expect(
      await client.$queryRawUnsafe<Record<string, unknown>[]>(`SELECT * FROM secret_versions`),
    ).toEqual(versionBefore);
    // The old kind of key still takes rows; a workspace key now can too.
    await client.$executeRawUnsafe(
      `UPDATE encryption_keys SET status = 'DECRYPT_ONLY' WHERE id = '${SIX.key}'`,
    );
    await addWorkspaceKey(client);
    expect(await keys(client)).toHaveLength(2);
  });

  it('is atomic: a failure late in the script changes nothing', async () => {
    const client = await fresh();
    const schema = await columnsOf(client);
    const original = readFileSync(join(MIGRATIONS_DIR, WORKSPACE_KEYS, 'migration.sql'), 'utf8');
    const failing = original.replace(/COMMIT;\s*$/, 'SELECT 1 / 0;\nCOMMIT;\n');
    expect(failing).not.toBe(original);
    expect(() => {
      deploy(through, { name: WORKSPACE_KEYS, sql: failing });
    }).toThrow();
    expect(await columnsOf(client)).toEqual(schema);
    expect(await keys(client)).toHaveLength(1);
  });

  it('has a rollback script that refuses while a workspace key is in use', async () => {
    const client = await fresh();
    const schema = await columnsOf(client);
    deploy(through);
    await addWorkspaceKey(client);
    // Point the stored version at the workspace key, as a rewrap would.
    await client.$executeRawUnsafe(
      `UPDATE secret_versions SET encryption_key_id = '${KEK_ROW}' WHERE id = '${SIX.version}'`,
    );
    expect(() => run(WORKSPACE_KEYS_ROLLBACK)).toThrow(/still in use/);
    expect(await keys(client)).toHaveLength(2);

    await client.$executeRawUnsafe(
      `UPDATE secret_versions SET encryption_key_id = '${SIX.key}' WHERE id = '${SIX.version}'`,
    );
    run(WORKSPACE_KEYS_ROLLBACK);
    expect(await columnsOf(client)).toEqual(schema);
    expect((await keys(client)).map((k) => k.id)).toEqual([SIX.key]);

    await client.$executeRawUnsafe(
      `DELETE FROM _prisma_migrations WHERE migration_name = '${WORKSPACE_KEYS}'`,
    );
    deploy(through);
    await addWorkspaceKey(client);
    expect(await keys(client)).toHaveLength(2);
  });
});

const REWRAPPABLE = '20261209100000_rewrappable_proposals';
const REWRAPPABLE_ROLLBACK = join(PACKAGE_DIR, 'prisma', 'rollbacks', `${REWRAPPABLE}.down.sql`);

describe(`migration ${REWRAPPABLE}`, { timeout: 180_000 }, () => {
  const phase6 = ALL.slice(0, ALL.indexOf(ROTATION_KIND));
  const before = ALL.slice(0, ALL.indexOf(REWRAPPABLE));
  const through = [...before, REWRAPPABLE];
  const ITEM = '0190e000-0000-7000-8000-0000000000c1';
  let db: PrismaClient | undefined;

  afterAll(async () => {
    await db?.$disconnect();
    const admin = createPrismaClient({ connectionString: baseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.$disconnect();
  });

  /** The Phase 7 schema with an open request that proposes an encrypted value. */
  async function fresh(): Promise<PrismaClient> {
    await db?.$disconnect();
    await recreateDatabase();
    deploy(phase6);
    db = createPrismaClient({ connectionString: url });
    await loadPhase6Data(db);
    await db.$executeRawUnsafe(
      `INSERT INTO change_request_items (id, workspace_id, change_request_id, operation, secret_id, secret_key, ciphertext, iv, auth_tag, encrypted_data_key, algorithm, envelope_version, encryption_key_id, kms_key_version)
       VALUES ('${ITEM}', '${SIX.workspace}', '${SIX.request}', 'UPDATE', '${SIX.secret}', 'API_KEY', decode('${'44'.repeat(32)}', 'hex'), decode('${'00'.repeat(12)}', 'hex'), decode('${'11'.repeat(16)}', 'hex'), decode('${'22'.repeat(61)}', 'hex'), 'AES_256_GCM', 1, '${SIX.key}', '1')`,
    );
    deploy(before);
    return db;
  }

  const item = async (client: PrismaClient) =>
    (
      await client.$queryRawUnsafe<Record<string, unknown>[]>(
        `SELECT * FROM change_request_items WHERE id = '${ITEM}'`,
      )
    )[0];
  const rewrap = (client: PrismaClient) =>
    client.$executeRawUnsafe(
      `UPDATE change_request_items SET encrypted_data_key = decode('${'55'.repeat(61)}', 'hex'), kms_key_version = '2' WHERE id = '${ITEM}'`,
    );
  const tamper = (client: PrismaClient) =>
    client.$executeRawUnsafe(
      `UPDATE change_request_items SET ciphertext = decode('${'66'.repeat(32)}', 'hex') WHERE id = '${ITEM}'`,
    );

  it('changes no row, and only unlocks the wrapped key of a proposed value', async () => {
    const client = await fresh();
    const stored = await item(client);
    await expect(rewrap(client)).rejects.toThrow(/immutable/);
    deploy(through);
    expect(await item(client)).toEqual(stored);
    await expect(rewrap(client)).resolves.toBe(1);
    await expect(tamper(client)).rejects.toThrow(/immutable/);
    expect((await item(client))?.ciphertext).toEqual(stored?.ciphertext);
  });

  it('has a rollback script that locks the wrapped key again and allows reapplying', async () => {
    const client = await fresh();
    deploy(through);
    execSync(
      `psql ${JSON.stringify(url.split('?')[0] ?? url)} -v ON_ERROR_STOP=1 -q -f ${JSON.stringify(REWRAPPABLE_ROLLBACK)}`,
      { stdio: 'pipe' },
    );
    await expect(rewrap(client)).rejects.toThrow(/immutable/);
    await client.$executeRawUnsafe(
      `DELETE FROM _prisma_migrations WHERE migration_name = '${REWRAPPABLE}'`,
    );
    deploy(through);
    await expect(rewrap(client)).resolves.toBe(1);
  });
});

const WORKSPACE_KIND = '20261209110000_workspace_key_change_kind';
const WORKSPACE_REQUESTS = '20261209110100_workspace_change_requests';
const WORKSPACE_REQUESTS_ROLLBACK = join(
  PACKAGE_DIR,
  'prisma',
  'rollbacks',
  `${WORKSPACE_REQUESTS}.down.sql`,
);

describe(`migrations ${WORKSPACE_KIND} and ${WORKSPACE_REQUESTS}`, { timeout: 180_000 }, () => {
  const phase6 = ALL.slice(0, ALL.indexOf(ROTATION_KIND));
  const before = ALL.slice(0, ALL.indexOf(WORKSPACE_KIND));
  const through = [...before, WORKSPACE_KIND, WORKSPACE_REQUESTS];
  let db: PrismaClient | undefined;

  afterAll(async () => {
    await db?.$disconnect();
    const admin = createPrismaClient({ connectionString: baseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.$disconnect();
  });

  /** The schema before these two migrations, holding an open request about an environment. */
  async function fresh(): Promise<PrismaClient> {
    await db?.$disconnect();
    await recreateDatabase();
    deploy(phase6);
    db = createPrismaClient({ connectionString: url });
    await loadPhase6Data(db);
    deploy(before);
    return db;
  }

  const requests = (client: PrismaClient) =>
    client.$queryRawUnsafe<Record<string, unknown>[]>(`SELECT * FROM change_requests ORDER BY id`);
  const addWorkspaceRequest = (client: PrismaClient) =>
    client.$executeRawUnsafe(
      `INSERT INTO change_requests (id, workspace_id, title, kind, status, required_approvals, requested_by_id, updated_at)
       VALUES (gen_random_uuid(), '${SIX.workspace}', 'Change the workspace key', 'WORKSPACE_KEY_CHANGE', 'PENDING_REVIEW', 1, '${SIX.user}', now())`,
    );

  it('run one directly after the other, the enum value first', () => {
    const at = ALL.indexOf(WORKSPACE_KIND);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(ALL[at + 1]).toBe(WORKSPACE_REQUESTS);
  });

  it('leave every existing request with its project and environment', async () => {
    const client = await fresh();
    const [stored] = await requests(client);
    deploy(through);
    const [after] = await requests(client);
    expect(after).toMatchObject({ ...stored, execute_after: null });
    expect(after?.project_id).toBe(SIX.project);
    expect(after?.environment_id).toBe(SIX.environment);
    // An existing kind still cannot lose them.
    await expect(
      client.$executeRawUnsafe(
        `UPDATE change_requests SET title = 'x', environment_id = NULL WHERE id = '${SIX.request}'`,
      ),
    ).rejects.toThrow();
    await expect(addWorkspaceRequest(client)).resolves.toBe(1);
  });

  it('is atomic: a failure late in the script changes nothing', async () => {
    const client = await fresh();
    const schema = await columnsOf(client);
    const original = readFileSync(
      join(MIGRATIONS_DIR, WORKSPACE_REQUESTS, 'migration.sql'),
      'utf8',
    );
    const failing = original.replace(/COMMIT;\s*$/, 'SELECT 1 / 0;\nCOMMIT;\n');
    expect(failing).not.toBe(original);
    expect(() => {
      deploy(through, { name: WORKSPACE_REQUESTS, sql: failing });
    }).toThrow();
    expect(await columnsOf(client)).toEqual(schema);
  });

  it('has a rollback script that refuses while a workspace request exists', async () => {
    const client = await fresh();
    const schema = await columnsOf(client);
    deploy(through);
    await addWorkspaceRequest(client);
    const run = () =>
      execSync(
        `psql ${JSON.stringify(url.split('?')[0] ?? url)} -v ON_ERROR_STOP=1 -q -f ${JSON.stringify(WORKSPACE_REQUESTS_ROLLBACK)}`,
        { stdio: 'pipe' },
      );
    expect(run).toThrow(/Workspace change requests exist/);
    await client.$executeRawUnsafe(
      `DELETE FROM change_requests WHERE kind = 'WORKSPACE_KEY_CHANGE'`,
    );
    run();
    expect(await columnsOf(client)).toEqual(schema);
    expect(await requests(client)).toHaveLength(1);
    await client.$executeRawUnsafe(
      `DELETE FROM _prisma_migrations WHERE migration_name IN ('${WORKSPACE_KIND}', '${WORKSPACE_REQUESTS}')`,
    );
    deploy(through);
    await expect(addWorkspaceRequest(client)).resolves.toBe(1);
  });
});

const KEY_CONFIGS = '20261209120000_workspace_key_configs';
const KEY_CONFIGS_ROLLBACK = join(PACKAGE_DIR, 'prisma', 'rollbacks', `${KEY_CONFIGS}.down.sql`);

describe(`migration ${KEY_CONFIGS}`, { timeout: 180_000 }, () => {
  const phase6 = ALL.slice(0, ALL.indexOf(ROTATION_KIND));
  const before = ALL.slice(0, ALL.indexOf(KEY_CONFIGS));
  const through = [...before, KEY_CONFIGS];
  const CREDENTIAL = '0190e000-0000-7000-8000-0000000000d1';
  let db: PrismaClient | undefined;

  afterAll(async () => {
    await db?.$disconnect();
    const admin = createPrismaClient({ connectionString: baseUrl });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await admin.$disconnect();
  });

  async function fresh(): Promise<PrismaClient> {
    await db?.$disconnect();
    await recreateDatabase();
    deploy(phase6);
    db = createPrismaClient({ connectionString: url });
    await loadPhase6Data(db);
    deploy(before);
    return db;
  }

  const onCustomerKey = async (client: PrismaClient) => {
    await client.$executeRawUnsafe(
      `INSERT INTO workspace_key_credentials (id, workspace_id, change_request_id, ciphertext, iv, auth_tag, wrapped_key, root_provider, root_key_ref, root_key_version)
       VALUES ('${CREDENTIAL}', '${SIX.workspace}', gen_random_uuid(), decode('${'77'.repeat(40)}', 'hex'), decode('${'00'.repeat(12)}', 'hex'), decode('${'11'.repeat(16)}', 'hex'), decode('${'88'.repeat(64)}', 'hex'), 'openbao', 'transit/envvault', 1)`,
    );
    await client.$executeRawUnsafe(
      `INSERT INTO workspace_key_configs (workspace_id, provider, credential_id, updated_at) VALUES ('${SIX.workspace}', 'VAULT_TRANSIT', '${CREDENTIAL}', now())`,
    );
  };

  it('adds two tables and changes no existing table or row', async () => {
    const client = await fresh();
    const schema = await columnsOf(client);
    const versions = await client.$queryRawUnsafe<unknown[]>(`SELECT * FROM secret_versions`);
    deploy(through);
    const after = await columnsOf(client);
    const {
      workspace_key_configs: configs,
      workspace_key_credentials: credentials,
      ...rest
    } = after;
    expect(rest).toEqual(schema);
    expect(configs).toContain('credential_id');
    expect(credentials).toContain('wrapped_key');
    expect(await client.$queryRawUnsafe<unknown[]>(`SELECT * FROM secret_versions`)).toEqual(
      versions,
    );
    await onCustomerKey(client);
  });

  it('has a rollback script that refuses while a workspace is on a customer key', async () => {
    const client = await fresh();
    const schema = await columnsOf(client);
    deploy(through);
    await onCustomerKey(client);
    const run = () =>
      execSync(
        `psql ${JSON.stringify(url.split('?')[0] ?? url)} -v ON_ERROR_STOP=1 -q -f ${JSON.stringify(KEY_CONFIGS_ROLLBACK)}`,
        { stdio: 'pipe' },
      );
    expect(run).toThrow(/customer managed key/);
    await client.$executeRawUnsafe(
      `UPDATE workspace_key_configs SET provider = 'PLATFORM', credential_id = NULL`,
    );
    run();
    expect(await columnsOf(client)).toEqual(schema);
    await client.$executeRawUnsafe(
      `DELETE FROM _prisma_migrations WHERE migration_name = '${KEY_CONFIGS}'`,
    );
    deploy(through);
    await onCustomerKey(client);
  });
});
