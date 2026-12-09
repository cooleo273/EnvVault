// `pnpm db:migrate`: applies migrations with `prisma migrate deploy`, after
// naming the database host and refusing one that is not this machine unless
// --database-host <host> matches it exactly.
//
// Plain JavaScript with no imports from this package, so it runs before
// anything is built (CI migrates first). The host rules repeat
// src/database-host.ts; database-host.test.ts holds the two to the same answers.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export function databaseHost(connectionString) {
  const url = new URL(connectionString);
  return url.searchParams.get('host') ?? url.hostname;
}

export function isLoopbackHost(host) {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase();
  return (
    name === '' ||
    name.startsWith('/') ||
    name === 'localhost' ||
    name === '::1' ||
    /^127(\.\d{1,3}){3}$/.test(name)
  );
}

export function checkDatabaseHost(connectionString, confirmed) {
  const host = databaseHost(connectionString);
  if (isLoopbackHost(host)) return { allowed: true, host };
  if (confirmed === undefined) {
    return {
      allowed: false,
      host,
      reason: `Refusing to migrate a database that is not on this machine. To continue, repeat the command with --database-host ${host}`,
    };
  }
  if (confirmed !== host) {
    return {
      allowed: false,
      host,
      reason: `--database-host does not match the configured host (${host}). Nothing was changed.`,
    };
  }
  return { allowed: true, host };
}

/** Returns the exit code. `run` applies the migrations; tests replace it. */
export function migrate(argv, env, io, run) {
  let confirmed;
  try {
    confirmed = parseArgs({
      args: argv,
      options: { 'database-host': { type: 'string' } },
    }).values['database-host'];
  } catch {
    io.err('Usage: pnpm db:migrate [--database-host <host>]');
    return 2;
  }
  const connectionString = env.DIRECT_URL ?? env.DATABASE_URL;
  if (!connectionString) {
    io.err('DIRECT_URL or DATABASE_URL must be set');
    return 1;
  }
  let check;
  try {
    check = checkDatabaseHost(connectionString, confirmed);
  } catch {
    io.err('The database URL is not a valid connection string');
    return 2;
  }
  io.err(`Database host: ${check.host === '' ? '(local socket)' : check.host}`);
  if (!check.allowed) {
    io.err(check.reason);
    return 2;
  }
  // Pinned, so the Prisma CLI cannot read another URL from a file in between.
  return run({ ...env, DIRECT_URL: connectionString, DATABASE_URL: connectionString });
}

if (import.meta.url === new URL(process.argv[1] ?? '', 'file://').href) {
  // Like prisma.config.ts: the repository root .env, with the environment taking precedence.
  const rootEnvFile = new URL('../../../.env', import.meta.url);
  if (existsSync(rootEnvFile)) process.loadEnvFile(rootEnvFile);
  process.exitCode = migrate(
    process.argv.slice(2),
    process.env,
    { err: (line) => process.stderr.write(`${line}\n`) },
    (env) => {
      // The Prisma CLI by its file, with this Node: no shell and no launcher script in between.
      const prisma = createRequire(import.meta.url).resolve('prisma/build/index.js');
      const result = spawnSync(process.execPath, [prisma, 'migrate', 'deploy'], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env,
        stdio: 'inherit',
      });
      return result.status ?? 1;
    },
  );
}
