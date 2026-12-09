import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyring, writeKeyringFile } from '@envvault/crypto';
import { databaseHost, isLoopbackHost, type PrismaClient } from '@envvault/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../config/env.js';
import { runOps } from './cli.js';
import { OpsContext } from './context.js';

// A name under the reserved .test domain: it never resolves, so nothing can be reached.
const REMOTE = 'db.remote.example.test';
const WRITING = [
  ['keys:migrate'],
  ['keys:migrate', '--to', 'local'],
  ['keys:rewrap'],
  ['keys:rotate', '--confirm', 'local-0'],
  ['keys:retire', '--version', '1'],
  ['audit:seal'],
  ['keyring:backup', '--recovery-key-file', '/nonexistent', '--out', '/nonexistent'],
];

describe('the database host guard of writing commands', () => {
  let directory: string;
  let keyring: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'envvault-ops-guard-'));
    keyring = join(directory, 'keyring.json');
    await writeKeyringFile(keyring, generateKeyring());
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  function run(args: string[], databaseUrl: string, shared?: PrismaClient) {
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    const env = {
      NODE_ENV: 'test',
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECT_TIMEOUT_MS: 1_000,
      ENCRYPTION_PROVIDER: 'local',
      ENCRYPTION_KEYRING_FILE: keyring,
      ENCRYPTION_SELF_MANAGED_ACKNOWLEDGED: false,
    } as unknown as Env;
    return runOps(args, io, new OpsContext(io, () => env, shared)).then((code) => ({
      code,
      text: lines.join('\n'),
    }));
  }

  /** A client that records whether anything tried to use it. */
  function untouchable() {
    const state = { touched: false };
    const client = new Proxy(
      {},
      {
        get: (_target, property) => {
          if (property === 'then') return undefined;
          state.touched = true;
          throw new Error('the database was used');
        },
      },
    ) as PrismaClient;
    return { state, client };
  }

  const remote = `postgresql://operator@${REMOTE}:5432/envvault`;

  it.each(WRITING)(
    'refuses %s on a host that is not this machine, before using the database',
    async (...args) => {
      const { state, client } = untouchable();
      const result = await run(args, remote, client);
      expect(result.code).toBe(2);
      expect(result.text).toContain(`Database host: ${REMOTE}`);
      expect(result.text).toContain('Refusing to write to a database that is not on this machine');
      expect(result.text).toContain(`--database-host ${REMOTE}`);
      expect(state.touched).toBe(false);
    },
  );

  it('refuses a host that does not match exactly', async () => {
    for (const wrong of [
      'localhost',
      `${REMOTE}.`,
      REMOTE.toUpperCase(),
      'remote.example.test',
      '',
    ]) {
      const { state, client } = untouchable();
      const result = await run(['keys:rewrap', '--database-host', wrong], remote, client);
      expect(result.code, wrong).toBe(2);
      expect(result.text).toContain('does not match the configured host');
      expect(state.touched).toBe(false);
    }
  });

  it('goes on to the database once the exact host is given, and then fails to reach it', async () => {
    const result = await run(['keys:rewrap', '--database-host', REMOTE], remote);
    expect(result.text).toContain(`Database host: ${REMOTE}`);
    expect(result.text).not.toContain('Refusing');
    // Past the guard: the failure is the connection, to a name that does not exist.
    expect(result.code).toBe(1);
    expect(result.text).toMatch(/Failed: (database error|unexpected error|file system error)/);
  }, 30_000);

  it('uses the host a connection string really reaches', () => {
    expect(databaseHost(remote)).toBe(REMOTE);
    expect(databaseHost(`postgresql://u@localhost/db?host=${REMOTE}`)).toBe(REMOTE);
    expect(databaseHost('postgresql://u@[::1]:5432/db')).toBe('[::1]');
    expect(databaseHost('postgresql:///db?host=/var/run/postgresql')).toBe('/var/run/postgresql');
  });

  it('treats only this machine as local', () => {
    for (const host of [
      'localhost',
      'LOCALHOST',
      '127.0.0.1',
      '127.8.9.10',
      '::1',
      '[::1]',
      '',
      '/tmp',
    ]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of [
      REMOTE,
      'localhost.example.test',
      '127.0.0.1.example.test',
      '10.0.0.5',
      '192.168.1.10',
      '0.0.0.0',
      '::',
      'ep-example.eu-central-1.aws.neon.tech',
    ]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });

  it('lets a writing command through on this machine and still names the host', async () => {
    const { state, client } = untouchable();
    const result = await run(
      ['keys:rewrap'],
      'postgresql://operator@localhost:5432/envvault',
      client,
    );
    expect(result.text).toContain('Database host: localhost');
    expect(result.text).not.toContain('Refusing');
    expect(state.touched).toBe(true);
  });

  it('does not guard commands that only read, or a backup that records nothing', async () => {
    for (const args of [
      ['keys:status'],
      ['keys:verify'],
      ['audit:verify'],
      [
        'keyring:backup',
        '--no-record',
        '--recovery-key-file',
        '/nonexistent',
        '--out',
        '/nonexistent',
      ],
    ]) {
      const { client } = untouchable();
      const result = await run(args, remote, client);
      expect(result.text, args.join(' ')).not.toContain('Refusing');
      expect(result.text).not.toContain('Database host:');
    }
  });
});
