import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createPrismaClient } from '../client.js';
import { checkDatabaseHost } from '../database-host.js';
import { syncAllWorkspaceRoles } from './provisioning.js';

// Entry point for `pnpm db:sync-catalog`: run after `db:migrate:deploy`.
// Like the Prisma CLI it prefers DIRECT_URL (Neon: the non-pooled URL).
const rootEnvFile = new URL('../../../../.env', import.meta.url);
if (existsSync(rootEnvFile)) {
  process.loadEnvFile(rootEnvFile);
}

const connectionString = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
if (!connectionString) {
  process.stderr.write('DIRECT_URL or DATABASE_URL must be set\n');
  process.exit(1);
}

// The root .env can name a shared database; this command writes roles and permissions.
const { values } = parseArgs({ options: { 'database-host': { type: 'string' } }, strict: false });
const confirmed = typeof values['database-host'] === 'string' ? values['database-host'] : undefined;
const check = checkDatabaseHost(connectionString, confirmed);
process.stderr.write(`Database host: ${check.host === '' ? '(local socket)' : check.host}\n`);
if (!check.allowed) {
  process.stderr.write(`${check.reason}\n`);
  process.exit(2);
}

const client = createPrismaClient({ connectionString, applicationName: 'envvault-sync-catalog' });
try {
  const { workspaces } = await syncAllWorkspaceRoles(client);
  process.stdout.write(
    `Synchronised permissions and built-in roles for ${String(workspaces)} workspaces.\n`,
  );
} catch (error) {
  process.stderr.write(`Sync failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  await client.$disconnect();
}
