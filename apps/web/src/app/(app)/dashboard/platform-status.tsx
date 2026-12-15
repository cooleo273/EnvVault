import { StatusBadge } from '@/components/feedback/status-badge';
import { getApiStatus } from './api-status';

/** One line on whether the API and its database answer. Platform level, not workspace data. */
export async function PlatformStatus() {
  const status = await getApiStatus();
  const isDevelopment = process.env.NODE_ENV === 'development';

  let database = <StatusBadge tone="neutral" label="Database unknown" />;
  if (status.databaseReady === true)
    database = <StatusBadge tone="success" label="Database ready" />;
  if (status.databaseReady === false)
    database = <StatusBadge tone="danger" label="Database not ready" />;

  return (
    <section
      aria-label="System status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t pt-4 text-xs text-muted-foreground"
    >
      {status.reachable ? (
        <StatusBadge tone="success" label="API operational" />
      ) : (
        <StatusBadge tone="danger" label="API unreachable" />
      )}
      {database}
      {isDevelopment ? (
        <span>
          Version <span className="font-mono">{status.version ?? 'unknown'}</span>
        </span>
      ) : null}
      {status.reachable ? null : isDevelopment ? (
        <span>
          Start the API with <code className="font-mono">pnpm dev:api</code> and reload this page.
        </span>
      ) : (
        <span>The API may be waking up after a quiet spell. Reload in a minute.</span>
      )}
    </section>
  );
}
