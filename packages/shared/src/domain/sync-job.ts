/**
 * The synchronisation job lifecycle. PostgreSQL enforces the same table with a
 * trigger (migration 20261029090100), so a bug in a worker cannot move a
 * finished job; `packages/database/test/integration/sync-engine.test.ts` keeps
 * the two in step.
 *
 * There is no PENDING state: whether a job needs approval is decided in the
 * transaction that creates it, or by the worker once it has a plan to approve.
 */

export const SYNC_JOB_STATUSES = [
  'AWAITING_APPROVAL',
  'QUEUED',
  'RUNNING',
  'SUCCEEDED',
  'PARTIAL',
  'FAILED',
  'RETRY_SCHEDULED',
  'CANCELLED',
  'DEAD_LETTERED',
] as const;
export type SyncJobStatus = (typeof SYNC_JOB_STATUSES)[number];

export const SYNC_JOB_TRANSITIONS: Record<SyncJobStatus, readonly SyncJobStatus[]> = {
  AWAITING_APPROVAL: ['QUEUED', 'CANCELLED'],
  QUEUED: ['RUNNING', 'CANCELLED'],
  RUNNING: [
    'AWAITING_APPROVAL',
    'SUCCEEDED',
    'PARTIAL',
    'FAILED',
    'RETRY_SCHEDULED',
    'CANCELLED',
    'DEAD_LETTERED',
  ],
  RETRY_SCHEDULED: ['RUNNING', 'CANCELLED'],
  SUCCEEDED: [],
  PARTIAL: [],
  FAILED: [],
  CANCELLED: [],
  DEAD_LETTERED: [],
};

/** Counted against the one job a mapping may have at a time. */
export const ACTIVE_SYNC_JOB_STATUSES = [
  'AWAITING_APPROVAL',
  'QUEUED',
  'RUNNING',
  'RETRY_SCHEDULED',
] as const satisfies readonly SyncJobStatus[];

export function canTransition(from: SyncJobStatus, to: SyncJobStatus): boolean {
  return SYNC_JOB_TRANSITIONS[from].includes(to);
}

export function isTerminalSyncStatus(status: SyncJobStatus): boolean {
  return SYNC_JOB_TRANSITIONS[status].length === 0;
}

export const SYNC_ENGINE = {
  maxAttempts: 5,
  /** Long enough for one write with its retries; renewed after every write. */
  leaseSeconds: 120,
  retryBaseSeconds: 30,
  retryMaxSeconds: 3600,
  /** Variables decrypted and written between authorization checks. */
  batchSize: 25,
  /** Failures in a row before a rule is paused or a connection is reported as failing. */
  repeatedFailures: 3,
} as const;

/**
 * Seconds until the next attempt: exponential with up to 20% jitter, so jobs
 * that failed together do not retry together. A provider's Retry-After is a
 * lower bound, because retrying sooner only fails again.
 */
export function retryDelaySeconds(
  attempt: number,
  retryAfterSeconds: number | null = null,
  random: () => number = Math.random,
): number {
  const exponent = Math.min(Math.max(attempt, 1) - 1, 16);
  const backoff = Math.min(
    SYNC_ENGINE.retryBaseSeconds * 2 ** exponent,
    SYNC_ENGINE.retryMaxSeconds,
  );
  const jittered = Math.round(backoff * (1 + random() * 0.2));
  return Math.min(Math.max(jittered, retryAfterSeconds ?? 0), SYNC_ENGINE.retryMaxSeconds);
}
