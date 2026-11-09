import { describe, expect, it } from 'vitest';
import { driftReport } from './drift.js';
import { decideResumed, type PlannedItem, snapshotOf } from './sync-plan.js';
import {
  afterTransientFailure,
  countOutcomes,
  type ItemResult,
  mergeResults,
  stopsRun,
} from './sync-result.js';

const item = (key: string, extra: Partial<PlannedItem> = {}): PlannedItem => ({
  key,
  action: 'create',
  conflict: null,
  needsOverwrite: false,
  needsRemoval: false,
  secretId: `secret-${key}`,
  versionId: `version-${key}`,
  providerVariableId: null,
  providerUpdatedAt: null,
  sensitive: false,
  ...extra,
});
const result = (key: string, outcome: ItemResult['outcome']): ItemResult => ({
  key,
  action: 'create',
  outcome,
  errorCode: null,
});
const options = { overwrite: false, removeManaged: false };

describe('decideResumed', () => {
  it('skips what an earlier attempt finished and continues with the rest', () => {
    const snapshot = snapshotOf([item('A'), item('B')]);
    const now = [
      item('A', { action: 'unchanged', providerVariableId: 'v1', providerUpdatedAt: 5 }),
      item('B'),
    ];
    const decisions = decideResumed(snapshot, now, options);
    expect(decisions?.map((d) => d.operation)).toEqual(['none', 'create']);
  });

  it('refuses a version nobody confirmed', () => {
    const snapshot = snapshotOf([item('A')]);
    expect(decideResumed(snapshot, [item('A', { versionId: 'newer' })], options)).toBeNull();
  });

  it('refuses a key nobody confirmed', () => {
    expect(decideResumed(snapshotOf([item('A')]), [item('A'), item('B')], options)).toBeNull();
  });

  it('never overwrites a conflict that appeared after the confirmation', () => {
    const snapshot = snapshotOf([item('A')]);
    const appeared = item('A', {
      action: 'conflict',
      conflict: 'unmanaged',
      needsOverwrite: true,
      providerVariableId: 'v1',
      providerUpdatedAt: 9,
    });
    const decisions = decideResumed(snapshot, [appeared], { ...options, overwrite: true });
    expect(decisions?.[0]?.operation).toBe('none');
  });

  it('still overwrites the conflict that was confirmed', () => {
    const conflict = item('A', {
      action: 'conflict',
      conflict: 'changed_externally',
      needsOverwrite: true,
      providerVariableId: 'v1',
      providerUpdatedAt: 9,
    });
    const decisions = decideResumed(snapshotOf([conflict]), [conflict], {
      ...options,
      overwrite: true,
    });
    expect(decisions?.[0]?.operation).toBe('update');
  });
});

describe('mergeResults', () => {
  it('keeps an earlier write that a later attempt sees as unchanged', () => {
    const merged = mergeResults([result('A', 'written')], [result('A', 'unchanged')]);
    expect(merged[0]?.outcome).toBe('written');
  });

  it('drops earlier failures that a later attempt resolved', () => {
    const merged = mergeResults([result('A', 'failed')], [result('A', 'written')]);
    expect(countOutcomes(merged)).toEqual({ written: 1 });
  });

  it('keeps an earlier removal the later plan no longer lists', () => {
    const merged = mergeResults([result('GONE', 'removed')], [result('A', 'written')]);
    expect(merged.map((r) => r.key)).toEqual(['A', 'GONE']);
  });
});

describe('retry decisions', () => {
  it('schedules a retry until the attempts run out', () => {
    expect(afterTransientFailure(1, 5, null).status).toBe('RETRY_SCHEDULED');
    expect(afterTransientFailure(5, 5, null).status).toBe('DEAD_LETTERED');
  });

  it('stops on failures every other variable would hit', () => {
    expect(stopsRun('PROVIDER_AUTH_FAILED')).toBe(true);
    expect(stopsRun('PROVIDER_RATE_LIMITED')).toBe(true);
    expect(stopsRun('PROVIDER_REJECTED')).toBe(false);
  });
});

describe('driftReport', () => {
  const plan = (items: PlannedItem[]) => ({ items, unrelated: 2, hash: 'a'.repeat(64) });
  const managed = (key: string) => ({
    key,
    providerVariableId: 'v1',
    providerUpdatedAt: 1n,
    secretVersionId: null,
  });
  const now = new Date('2026-11-01T00:00:00Z');

  it('never reports a matching variable as verified', () => {
    const report = driftReport({
      mappingId: '00000000-0000-7000-8000-000000000000',
      plan: plan([item('A', { action: 'unchanged', providerVariableId: 'v1' })]),
      managed: [managed('A')],
      lastSuccessfulSyncAt: null,
      now,
    });
    expect(report.status).toBe('NO_DRIFT_DETECTED');
    expect(report.items[0]).toMatchObject({
      kind: 'NO_DRIFT_DETECTED',
      verification: 'VALUE_NOT_VERIFIABLE',
    });
  });

  it('tells a deleted managed variable from one never synchronised', () => {
    const report = driftReport({
      mappingId: '00000000-0000-7000-8000-000000000000',
      plan: plan([item('GONE'), item('NEW')]),
      managed: [managed('GONE')],
      lastSuccessfulSyncAt: null,
      now,
    });
    expect(report.status).toBe('DRIFTED');
    expect(report.counts).toEqual({ MISSING_MANAGED: 1, NOT_SYNCED: 1 });
  });
});
