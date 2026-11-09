import {
  AUTOMATION_ERROR_CODES,
  INTEGRATION_ERROR_CODES,
  retryDelaySeconds,
} from '@envvault/shared';
import type { PlannedItem } from './sync-plan.js';

export type Outcome =
  'written' | 'removed' | 'unchanged' | 'skipped' | 'failed' | 'not_attempted' | 'uncertain';

export interface ItemResult {
  key: string;
  action: PlannedItem['action'];
  outcome: Outcome;
  errorCode: string | null;
}

export function countOutcomes(results: ItemResult[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of results) counts[r.outcome] = (counts[r.outcome] ?? 0) + 1;
  return counts;
}

const WRITES: Outcome[] = ['written', 'removed'];

/**
 * Results across attempts. A later attempt sees an earlier write as unchanged,
 * or not at all once removed, and neither should erase that the write happened.
 */
export function mergeResults(earlier: ItemResult[], latest: ItemResult[]): ItemResult[] {
  const merged = new Map(earlier.filter((r) => WRITES.includes(r.outcome)).map((r) => [r.key, r]));
  for (const result of latest) {
    const before = merged.get(result.key);
    if (before && result.outcome === 'unchanged') continue;
    merged.set(result.key, result);
  }
  return [...merged.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export function isTransient(code: string): boolean {
  return (
    code === INTEGRATION_ERROR_CODES.PROVIDER_RATE_LIMITED ||
    code === INTEGRATION_ERROR_CODES.PROVIDER_UNAVAILABLE ||
    code === AUTOMATION_ERROR_CODES.WORKER_LOST
  );
}

/** Stops the run: the same failure would hit every remaining variable. */
export function stopsRun(code: string): boolean {
  return (
    isTransient(code) ||
    code === INTEGRATION_ERROR_CODES.PROVIDER_AUTH_FAILED ||
    code === INTEGRATION_ERROR_CODES.PROVIDER_FORBIDDEN
  );
}

export interface RetryDecision {
  status: 'RETRY_SCHEDULED' | 'DEAD_LETTERED';
  delaySeconds: number;
}

/** What a transient failure leads to. Permanent failures never come here. */
export function afterTransientFailure(
  attempt: number,
  maxAttempts: number,
  retryAfterSeconds: number | null,
): RetryDecision {
  if (attempt >= maxAttempts) return { status: 'DEAD_LETTERED', delaySeconds: 0 };
  return {
    status: 'RETRY_SCHEDULED',
    delaySeconds: retryDelaySeconds(attempt, retryAfterSeconds),
  };
}
