import type { IntegrationHealthStatus, SyncJob } from '@envvault/shared';
import type { StatusTone } from '@/design/tokens';

export const JOB_STATUS: Record<SyncJob['status'], { label: string; tone: StatusTone }> = {
  AWAITING_APPROVAL: { label: 'Awaiting approval', tone: 'warning' },
  QUEUED: { label: 'Queued', tone: 'neutral' },
  RUNNING: { label: 'Running', tone: 'info' },
  SUCCEEDED: { label: 'Succeeded', tone: 'success' },
  PARTIAL: { label: 'Partly succeeded', tone: 'warning' },
  FAILED: { label: 'Failed', tone: 'danger' },
  RETRY_SCHEDULED: { label: 'Retry scheduled', tone: 'warning' },
  CANCELLED: { label: 'Cancelled', tone: 'neutral' },
  DEAD_LETTERED: { label: 'Out of attempts', tone: 'danger' },
};

export const TRIGGER_LABELS: Record<SyncJob['trigger'], string> = {
  MANUAL: 'Manual',
  SCHEDULED: 'Schedule',
  SECRET_CHANGED: 'Secret update',
  RECONCILIATION: 'Reconciliation',
};

export const HEALTH: Record<IntegrationHealthStatus, { label: string; tone: StatusTone }> = {
  ACTIVE: { label: 'Healthy', tone: 'success' },
  DEGRADED: { label: 'Degraded', tone: 'warning' },
  AUTH_EXPIRED: { label: 'Token expired', tone: 'danger' },
  PERMISSION_DENIED: { label: 'Permission denied', tone: 'danger' },
  PROVIDER_UNAVAILABLE: { label: 'Provider unavailable', tone: 'warning' },
  DISABLED: { label: 'Disabled', tone: 'neutral' },
  UNKNOWN: { label: 'Not checked', tone: 'neutral' },
};

const UTC = new Intl.DateTimeFormat('en', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});

/** Everything runs in UTC, so times say so rather than leaving people to guess. */
export function utc(value: string | null): string {
  return value ? `${UTC.format(new Date(value))} UTC` : 'Never';
}
