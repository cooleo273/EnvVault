import { describe, expect, it } from 'vitest';
import {
  ACTIVE_SYNC_JOB_STATUSES,
  canTransition,
  isTerminalSyncStatus,
  retryDelaySeconds,
  SYNC_ENGINE,
  SYNC_JOB_STATUSES,
} from './sync-job.js';

describe('sync job transitions', () => {
  it('never leaves a finished state', () => {
    for (const from of ['SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'DEAD_LETTERED'] as const) {
      expect(isTerminalSyncStatus(from)).toBe(true);
      for (const to of SYNC_JOB_STATUSES) expect(canTransition(from, to)).toBe(false);
    }
  });

  it('only reaches the running state from a claimable state', () => {
    const into = SYNC_JOB_STATUSES.filter((s) => canTransition(s, 'RUNNING'));
    expect(into.sort()).toEqual(['QUEUED', 'RETRY_SCHEDULED']);
  });

  it('cannot run a job awaiting approval without queueing it first', () => {
    expect(canTransition('AWAITING_APPROVAL', 'RUNNING')).toBe(false);
    expect(canTransition('AWAITING_APPROVAL', 'QUEUED')).toBe(true);
  });

  it('lets every active job be cancelled', () => {
    for (const status of ACTIVE_SYNC_JOB_STATUSES) {
      expect(isTerminalSyncStatus(status)).toBe(false);
      expect(canTransition(status, 'CANCELLED')).toBe(true);
    }
  });
});

describe('retry backoff', () => {
  const noJitter = () => 0;

  it('doubles from the base delay', () => {
    expect(retryDelaySeconds(1, null, noJitter)).toBe(30);
    expect(retryDelaySeconds(2, null, noJitter)).toBe(60);
    expect(retryDelaySeconds(3, null, noJitter)).toBe(120);
  });

  it('adds at most a fifth of jitter', () => {
    expect(retryDelaySeconds(1, null, () => 1)).toBe(36);
  });

  it('never waits longer than the maximum', () => {
    expect(retryDelaySeconds(40, null, () => 1)).toBe(SYNC_ENGINE.retryMaxSeconds);
    expect(retryDelaySeconds(1, 999_999, noJitter)).toBe(SYNC_ENGINE.retryMaxSeconds);
  });

  it('honours a longer Retry-After and ignores a shorter one', () => {
    expect(retryDelaySeconds(1, 300, noJitter)).toBe(300);
    expect(retryDelaySeconds(3, 5, noJitter)).toBe(120);
  });
});
