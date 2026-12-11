import { describe, expect, it } from 'vitest';
// @ts-expect-error The migrate script is plain JavaScript without type declarations.
import * as script from '../scripts/migrate.mjs';
import { checkDatabaseHost, databaseHost, isLoopbackHost } from './database-host.js';

// A name under the reserved .test domain: it never resolves.
const REMOTE = 'db.remote.example.test';
const remote = `postgresql://operator@${REMOTE}:5432/envvault`;

describe('database host check', () => {
  it('allows this machine without being asked', () => {
    for (const url of [
      'postgresql://u@localhost:5432/db',
      'postgresql://u@127.0.0.1/db',
      'postgresql://u@[::1]:5432/db',
      'postgresql:///db?host=/var/run/postgresql',
    ]) {
      expect(checkDatabaseHost(url, undefined).allowed, url).toBe(true);
    }
  });

  it('refuses another host until that exact host is given', () => {
    const refused = checkDatabaseHost(remote, undefined);
    expect(refused).toMatchObject({ allowed: false, host: REMOTE });
    expect(refused.allowed ? '' : refused.reason).toContain(`--database-host ${REMOTE}`);
    for (const wrong of ['localhost', `${REMOTE}.`, REMOTE.toUpperCase(), '']) {
      expect(checkDatabaseHost(remote, wrong).allowed, wrong).toBe(false);
    }
    expect(checkDatabaseHost(remote, REMOTE)).toEqual({ allowed: true, host: REMOTE });
  });

  it('reads the host the way the driver does, including the host parameter', () => {
    expect(databaseHost(`postgresql://u@localhost/db?host=${REMOTE}`)).toBe(REMOTE);
    expect(checkDatabaseHost(`postgresql://u@localhost/db?host=${REMOTE}`, undefined).allowed).toBe(
      false,
    );
  });

  it('does not mistake a remote name for this machine', () => {
    for (const host of [
      'localhost.example.test',
      '127.0.0.1.example.test',
      '10.0.0.5',
      '0.0.0.0',
      '::',
    ]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
});

interface MigrateScript {
  databaseHost: typeof databaseHost;
  isLoopbackHost: typeof isLoopbackHost;
  checkDatabaseHost: typeof checkDatabaseHost;
  migrate: (
    argv: string[],
    env: Record<string, string | undefined>,
    io: { err: (line: string) => void },
    run: (env: Record<string, string | undefined>) => number,
  ) => number;
}
const migrateScript = script as MigrateScript;

describe('pnpm db:migrate', () => {
  function migrate(argv: string[], env: Record<string, string | undefined>) {
    const lines: string[] = [];
    const ran: Record<string, string | undefined>[] = [];
    const code = migrateScript.migrate(argv, env, { err: (line) => lines.push(line) }, (given) => {
      ran.push(given);
      return 0;
    });
    return { code, text: lines.join('\n'), ran };
  }

  it('gives the same answers as the guard of the operator commands', () => {
    const urls = [
      remote,
      'postgresql://u@localhost:5432/db',
      'postgresql://u@127.0.0.1/db',
      'postgresql://u@[::1]:5432/db',
      'postgresql:///db?host=/var/run/postgresql',
      `postgresql://u@localhost/db?host=${REMOTE}`,
      'postgresql://u@10.0.0.5/db',
    ];
    for (const url of urls) {
      expect(migrateScript.databaseHost(url), url).toBe(databaseHost(url));
      for (const confirmed of [undefined, REMOTE, 'localhost', '10.0.0.5']) {
        expect(migrateScript.checkDatabaseHost(url, confirmed).allowed, url).toBe(
          checkDatabaseHost(url, confirmed).allowed,
        );
      }
    }
    for (const host of ['localhost', '127.0.0.1', '::1', '', '/tmp', REMOTE, '0.0.0.0', '::']) {
      expect(migrateScript.isLoopbackHost(host), host).toBe(isLoopbackHost(host));
    }
  });

  it('refuses a database that is not on this machine, and runs nothing', () => {
    for (const env of [{ DIRECT_URL: remote }, { DATABASE_URL: remote }]) {
      const result = migrate([], env);
      expect(result.code).toBe(2);
      expect(result.text).toContain(`Database host: ${REMOTE}`);
      expect(result.text).toContain(`--database-host ${REMOTE}`);
      expect(result.ran).toEqual([]);
    }
    const wrong = migrate(['--database-host', 'localhost'], { DIRECT_URL: remote });
    expect(wrong.code).toBe(2);
    expect(wrong.text).toContain('does not match the configured host');
    expect(wrong.ran).toEqual([]);
  });

  it('prefers DIRECT_URL, and checks that one', () => {
    const local = 'postgresql://u@localhost:5432/db';
    expect(migrate([], { DIRECT_URL: remote, DATABASE_URL: local }).code).toBe(2);
    const result = migrate([], { DIRECT_URL: local, DATABASE_URL: remote });
    expect(result.code).toBe(0);
    // What was checked is what Prisma is given, in both variables.
    expect(result.ran).toEqual([{ DIRECT_URL: local, DATABASE_URL: local }]);
  });

  it('goes on once the exact host is given', () => {
    const result = migrate(['--database-host', REMOTE], { DIRECT_URL: remote });
    expect(result.code).toBe(0);
    expect(result.text).toContain(`Database host: ${REMOTE}`);
    expect(result.ran).toEqual([{ DIRECT_URL: remote, DATABASE_URL: remote }]);
  });

  it('needs a database URL and understands no other option', () => {
    expect(migrate([], {}).code).toBe(1);
    expect(migrate(['--force'], { DIRECT_URL: remote }).code).toBe(2);
    expect(migrate([], { DIRECT_URL: 'not a url' }).code).toBe(2);
  });
});
