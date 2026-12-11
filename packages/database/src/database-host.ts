/** The host a connection string reaches. libpq also accepts it as a `host` parameter. */
export function databaseHost(connectionString: string): string {
  const url = new URL(connectionString);
  return url.searchParams.get('host') ?? url.hostname;
}

/** True for this machine only: a loopback name or address, or a socket directory. */
export function isLoopbackHost(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase();
  return (
    name === '' ||
    name.startsWith('/') ||
    name === 'localhost' ||
    name === '::1' ||
    /^127(\.\d{1,3}){3}$/.test(name)
  );
}

export type DatabaseHostCheck =
  { allowed: true; host: string } | { allowed: false; host: string; reason: string };

/**
 * Decides whether a command may write to the database a connection string
 * names. A developer's .env can point at a shared database, and a command run
 * without thinking would then write there. This machine is always allowed;
 * any other host only when the operator typed that exact host.
 */
export function checkDatabaseHost(
  connectionString: string,
  confirmed: string | undefined,
): DatabaseHostCheck {
  const host = databaseHost(connectionString);
  if (isLoopbackHost(host)) return { allowed: true, host };
  if (confirmed === undefined) {
    return {
      allowed: false,
      host,
      reason: `Refusing to write to a database that is not on this machine. To continue, repeat the command with --database-host ${host}`,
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
