import { describe, expect, it } from 'vitest';
import {
  ACTIVE_ROTATION_STATUSES,
  canTransitionRotation,
  DETECTION_RULES,
  detectionBucket,
  dueWarnings,
  isRotationCancellable,
  isRotationDue,
  LIFECYCLE_DEFAULTS,
  lifecycleHealth,
  lifecycleStatus,
  lifecycleWorkflow,
  nextRotationAfter,
  ROTATION_STATUSES,
  ROTATION_STEPS,
  ROTATION_TRANSITIONS,
  rotationBackoffMs,
} from './lifecycle.js';

const DAY = 86_400_000;
const NOW = new Date('2026-06-01T12:00:00.000Z');
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY);
const warningDays = LIFECYCLE_DEFAULTS.warningDays;

describe('lifecycleHealth', () => {
  it('is UNKNOWN without a recorded expiry, whatever else is known', () => {
    expect(lifecycleHealth({ expiresAt: null, warningDays }, NOW)).toBe('UNKNOWN');
    expect(lifecycleHealth({ expiresAt: null, warningDays: [] }, NOW)).toBe('UNKNOWN');
  });

  it('grades a recorded expiry against the widest threshold', () => {
    expect(lifecycleHealth({ expiresAt: inDays(31), warningDays }, NOW)).toBe('ACTIVE');
    expect(lifecycleHealth({ expiresAt: inDays(30), warningDays }, NOW)).toBe('EXPIRING_SOON');
    expect(lifecycleHealth({ expiresAt: inDays(1), warningDays }, NOW)).toBe('EXPIRING_SOON');
    expect(lifecycleHealth({ expiresAt: inDays(20), warningDays: [7, 1] }, NOW)).toBe('ACTIVE');
    expect(lifecycleHealth({ expiresAt: inDays(20), warningDays: [] }, NOW)).toBe('ACTIVE');
  });

  it('is EXPIRED at the instant of expiry and after it', () => {
    expect(lifecycleHealth({ expiresAt: NOW, warningDays }, NOW)).toBe('EXPIRED');
    expect(lifecycleHealth({ expiresAt: inDays(-400), warningDays }, NOW)).toBe('EXPIRED');
  });
});

describe('lifecycleStatus', () => {
  it('shows the workflow state when there is one, and the health otherwise', () => {
    expect(lifecycleStatus('EXPIRED', 'IDLE')).toBe('EXPIRED');
    expect(lifecycleStatus('UNKNOWN', 'IDLE')).toBe('UNKNOWN');
    expect(lifecycleStatus('EXPIRED', 'ROTATING')).toBe('ROTATING');
    expect(lifecycleStatus('ACTIVE', 'VALIDATION_FAILED')).toBe('VALIDATION_FAILED');
    expect(lifecycleStatus('ACTIVE', 'REVOKED')).toBe('REVOKED');
  });
});

describe('lifecycleWorkflow', () => {
  const none = { revoked: false, active: null, lastFinished: null };

  it('puts revocation first, then the active rotation, then the last failure', () => {
    expect(lifecycleWorkflow(none)).toBe('IDLE');
    expect(lifecycleWorkflow({ ...none, revoked: true, active: 'RUNNING' })).toBe('REVOKED');
    expect(lifecycleWorkflow({ ...none, active: 'AWAITING_APPROVAL' })).toBe('ROTATION_PENDING');
    expect(lifecycleWorkflow({ ...none, active: 'NEEDS_ATTENTION' })).toBe('ROTATION_FAILED');
    for (const active of ['QUEUED', 'RUNNING', 'WAITING', 'RETRY_SCHEDULED'] as const) {
      expect(lifecycleWorkflow({ ...none, active })).toBe('ROTATING');
    }
  });

  it('tells a failed validation from any other failure', () => {
    const failed = (errorCode: string | null) =>
      lifecycleWorkflow({ ...none, lastFinished: { status: 'FAILED', errorCode } });
    expect(failed('ROTATION_VALIDATION_FAILED')).toBe('VALIDATION_FAILED');
    expect(failed('ROTATION_PROVIDER_FAILED')).toBe('ROTATION_FAILED');
    expect(failed(null)).toBe('ROTATION_FAILED');
    expect(
      lifecycleWorkflow({ ...none, lastFinished: { status: 'SUCCEEDED', errorCode: null } }),
    ).toBe('IDLE');
  });
});

describe('dueWarnings', () => {
  it('returns thresholds reached and not yet announced, widest first', () => {
    const input = { expiresAt: inDays(10), warningDays, warned: [] as number[] };
    expect(dueWarnings(input, NOW)).toEqual([30, 14]);
    expect(dueWarnings({ ...input, warned: [30] }, NOW)).toEqual([14]);
    expect(dueWarnings({ ...input, warned: [30, 14] }, NOW)).toEqual([]);
    expect(dueWarnings({ ...input, expiresAt: inDays(1) }, NOW)).toEqual([30, 14, 7, 1]);
  });

  it('has nothing to warn about without a date, before the first threshold or after expiry', () => {
    expect(dueWarnings({ expiresAt: null, warningDays, warned: [] }, NOW)).toEqual([]);
    expect(dueWarnings({ expiresAt: inDays(45), warningDays, warned: [] }, NOW)).toEqual([]);
    expect(dueWarnings({ expiresAt: inDays(-1), warningDays, warned: [] }, NOW)).toEqual([]);
  });

  it('ignores a repeated threshold', () => {
    expect(dueWarnings({ expiresAt: inDays(3), warningDays: [7, 7, 1], warned: [] }, NOW)).toEqual([
      7,
    ]);
  });
});

describe('rotation schedule', () => {
  it('schedules nothing without an interval', () => {
    expect(nextRotationAfter(NOW, null)).toBeNull();
    expect(nextRotationAfter(NOW, 30)).toEqual(inDays(30));
  });

  it('treats an elapsed interval as due and a missing date as not due', () => {
    expect(isRotationDue(null, NOW)).toBe(false);
    expect(isRotationDue(inDays(1), NOW)).toBe(false);
    expect(isRotationDue(NOW, NOW)).toBe(true);
    expect(isRotationDue(inDays(-1), NOW)).toBe(true);
  });

  it('backs off exponentially up to one hour', () => {
    expect(rotationBackoffMs(1)).toBe(30_000);
    expect(rotationBackoffMs(2)).toBe(60_000);
    expect(rotationBackoffMs(3)).toBe(120_000);
    expect(rotationBackoffMs(0)).toBe(30_000);
    expect(rotationBackoffMs(50)).toBe(3_600_000);
  });
});

describe('rotation state machine', () => {
  it('ends in terminal states that lead nowhere', () => {
    for (const status of ['SUCCEEDED', 'FAILED', 'CANCELLED'] as const) {
      expect(ROTATION_TRANSITIONS[status]).toEqual([]);
    }
    expect(Object.keys(ROTATION_TRANSITIONS).sort()).toEqual([...ROTATION_STATUSES].sort());
  });

  it('never runs a rotation that still waits for approval', () => {
    expect(canTransitionRotation('AWAITING_APPROVAL', 'RUNNING')).toBe(false);
    expect(canTransitionRotation('AWAITING_APPROVAL', 'QUEUED')).toBe(true);
    expect(canTransitionRotation('QUEUED', 'RUNNING')).toBe(true);
  });

  it('lets an uncertain rotation only be closed, never resumed', () => {
    expect(ROTATION_TRANSITIONS.NEEDS_ATTENTION).toEqual(['FAILED']);
    expect(canTransitionRotation('NEEDS_ATTENTION', 'RUNNING')).toBe(false);
    expect(canTransitionRotation('PARTIAL', 'QUEUED')).toBe(true);
    expect(canTransitionRotation('PARTIAL', 'CANCELLED')).toBe(false);
  });

  it('holds the slot of a credential until a rotation is finished or partial', () => {
    expect([...ACTIVE_ROTATION_STATUSES].sort()).toEqual([
      'AWAITING_APPROVAL',
      'NEEDS_ATTENTION',
      'QUEUED',
      'RETRY_SCHEDULED',
      'RUNNING',
      'WAITING',
    ]);
  });

  it('offers cancelling only before the replacement is stored', () => {
    expect(isRotationCancellable('AWAITING_APPROVAL', 'AUTHORIZE')).toBe(true);
    expect(isRotationCancellable('RUNNING', 'VALIDATE')).toBe(true);
    expect(isRotationCancellable('RUNNING', 'STORE')).toBe(false);
    expect(isRotationCancellable('RETRY_SCHEDULED', 'REVOKE')).toBe(false);
    expect(isRotationCancellable('WAITING', 'SYNC')).toBe(false);
    expect(isRotationCancellable('SUCCEEDED', 'COMPLETE')).toBe(false);
    expect(ROTATION_STEPS.indexOf('REVOKE')).toBeGreaterThan(ROTATION_STEPS.indexOf('ACTIVATE'));
    expect(ROTATION_STEPS.indexOf('ACTIVATE')).toBeGreaterThan(ROTATION_STEPS.indexOf('SYNC'));
    expect(ROTATION_STEPS.indexOf('STORE')).toBeGreaterThan(ROTATION_STEPS.indexOf('VALIDATE'));
  });
});

describe('detection rules', () => {
  it('have unique keys and bounded defaults', () => {
    expect(new Set(DETECTION_RULES.map((r) => r.key)).size).toBe(DETECTION_RULES.length);
    for (const rule of DETECTION_RULES) {
      expect(rule.threshold).toBeGreaterThan(0);
      expect(rule.windowMinutes).toBeGreaterThan(0);
      expect(rule.actions.length).toBeGreaterThan(0);
    }
  });

  it('puts every evaluation of one window in one bucket', () => {
    const at = new Date('2026-06-01T12:07:00.000Z');
    expect(detectionBucket(at, 15)).toBe(detectionBucket(new Date(at.getTime() + 60_000), 15));
    expect(detectionBucket(at, 15)).not.toBe(
      detectionBucket(new Date(at.getTime() + 16 * 60_000), 15),
    );
  });
});
