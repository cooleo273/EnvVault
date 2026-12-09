import type { Rotation, RotationProviderInfo, SecurityAlert } from '@envvault/shared';
import { describe, expect, it } from 'vitest';
import {
  alertFacts,
  alertIdFromParams,
  alertKindExplanation,
  alertQueryFromParams,
  buildProviderConfig,
  dateInputToIso,
  daysLeft,
  effectivePolicyRows,
  formatDaysLeft,
  formatWindow,
  isoToDateInput,
  isRotationMoving,
  LIFECYCLE_STATUS,
  lifecycleQueryFromParams,
  parseWarningDays,
  partialSummary,
  providerLabel,
  seriesRows,
  stepTimeline,
  summaryDaysFromParams,
  targetResultLabel,
} from './format';

const ID = '0199f000-0000-7000-8000-0000000000a1';
const NOW = new Date('2026-12-08T12:00:00.000Z');

const EXTERNAL: Rotation['external'] = {
  created: false,
  activated: false,
  previousRevoked: false,
  replacementRevoked: false,
  uncertainStep: null,
};

describe('lifecycle status labels', () => {
  it('words a missing expiry as unknown, not as healthy', () => {
    expect(LIFECYCLE_STATUS.UNKNOWN.label).toBe('Unknown expiry');
    expect(LIFECYCLE_STATUS.UNKNOWN.tone).toBe('lifecycle-inactive');
    expect(LIFECYCLE_STATUS.EXPIRING_SOON.label).toBe('Expiring soon');
  });
});

describe('stepTimeline', () => {
  const states = (status: Rotation['status'], step: Rotation['step']) =>
    stepTimeline({ status, step }).map((s) => s.state);

  it('lists the eight steps in order', () => {
    expect(stepTimeline({ status: 'QUEUED', step: 'AUTHORIZE' }).map((s) => s.step)).toEqual([
      'AUTHORIZE',
      'CREATE',
      'VALIDATE',
      'STORE',
      'SYNC',
      'ACTIVATE',
      'REVOKE',
      'COMPLETE',
    ]);
  });

  it('marks every step done after success', () => {
    expect(states('SUCCEEDED', 'COMPLETE')).toEqual(Array(8).fill('done'));
  });

  it('marks the step of a moving rotation as current', () => {
    expect(states('RUNNING', 'VALIDATE')).toEqual([
      'done',
      'done',
      'current',
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
    ]);
    expect(states('AWAITING_APPROVAL', 'AUTHORIZE')[0]).toBe('current');
    expect(states('WAITING', 'SYNC')[4]).toBe('current');
  });

  it('marks the step a rotation stopped at as failed', () => {
    expect(states('FAILED', 'CREATE').slice(0, 3)).toEqual(['done', 'failed', 'pending']);
    expect(states('NEEDS_ATTENTION', 'ACTIVATE')[5]).toBe('failed');
    expect(states('PARTIAL', 'REVOKE')[6]).toBe('failed');
  });

  it('leaves the step of a cancelled rotation as not reached', () => {
    expect(states('CANCELLED', 'AUTHORIZE')).toEqual(Array(8).fill('pending'));
  });
});

describe('isRotationMoving', () => {
  it('is true only while the outcome is still open', () => {
    expect(isRotationMoving('QUEUED')).toBe(true);
    expect(isRotationMoving('RETRY_SCHEDULED')).toBe(true);
    expect(isRotationMoving('NEEDS_ATTENTION')).toBe(false);
    expect(isRotationMoving('SUCCEEDED')).toBe(false);
  });
});

describe('days left', () => {
  it('rounds whole days up', () => {
    expect(daysLeft('2026-12-13T12:00:00.000Z', NOW)).toBe(5);
    expect(daysLeft('2026-12-09T13:00:00.000Z', NOW)).toBe(2);
  });

  it('never invents a date for an unknown expiry', () => {
    expect(formatDaysLeft(null, NOW)).toBe('Unknown');
  });

  it('formats what is left and what has passed', () => {
    expect(formatDaysLeft('2026-12-13T12:00:00.000Z', NOW)).toBe('5 days left');
    expect(formatDaysLeft('2026-12-09T12:00:00.000Z', NOW)).toBe('1 day left');
    expect(formatDaysLeft('2026-12-08T18:00:00.000Z', NOW)).toBe('Less than a day left');
    expect(formatDaysLeft('2026-12-08T06:00:00.000Z', NOW)).toBe('Expired today');
    expect(formatDaysLeft('2026-12-07T06:00:00.000Z', NOW)).toBe('Expired 1 day ago');
    expect(formatDaysLeft('2026-11-28T12:00:00.000Z', NOW)).toBe('Expired 10 days ago');
  });
});

describe('date inputs', () => {
  it('reads a date input as the start of that day in UTC', () => {
    expect(dateInputToIso('2026-12-31')).toBe('2026-12-31T00:00:00.000Z');
    expect(dateInputToIso('31/12/2026')).toBeNull();
    expect(dateInputToIso('2026-13-40')).toBeNull();
  });

  it('writes a stored date back to the input', () => {
    expect(isoToDateInput('2026-12-31T00:00:00.000Z')).toBe('2026-12-31');
    expect(isoToDateInput(null)).toBe('');
  });
});

describe('parseWarningDays', () => {
  it('treats an empty field as inherit', () => {
    expect(parseWarningDays('  ')).toBeNull();
  });

  it('sorts widest first and drops repeats', () => {
    expect(parseWarningDays('7, 30 14,7')).toEqual([30, 14, 7]);
  });

  it('rejects anything that is not whole days from 1 to 365', () => {
    expect(parseWarningDays('0')).toBe('invalid');
    expect(parseWarningDays('366')).toBe('invalid');
    expect(parseWarningDays('7.5')).toBe('invalid');
    expect(parseWarningDays('soon')).toBe('invalid');
  });
});

describe('effectivePolicyRows', () => {
  it('names where each inherited value comes from', () => {
    const rows = effectivePolicyRows({
      warningDays: [30, 14, 7, 1],
      warningDaysSource: 'DEFAULT',
      rotationIntervalDays: 90,
      rotationIntervalSource: 'ENVIRONMENT',
      requireApproval: true,
      approvalSources: ['POLICY', 'REVIEW'],
    });
    expect(rows[0]).toEqual({
      name: 'Expiry warnings',
      value: '30, 14, 7, 1 days before expiry',
      source: 'built in default',
    });
    expect(rows[1]).toMatchObject({
      value: 'Every 90 days',
      source: 'inherited from the environment',
    });
    expect(rows[2]?.value).toBe('Required');
    expect(rows[2]?.source).toContain('this policy asks for it');
    expect(rows[2]?.source).toContain('the environment asks for reviewers');
  });

  it('says so when nothing sets an interval or an approval', () => {
    const rows = effectivePolicyRows({
      warningDays: [7],
      warningDaysSource: 'POLICY',
      rotationIntervalDays: null,
      rotationIntervalSource: 'NONE',
      requireApproval: false,
      approvalSources: [],
    });
    expect(rows[1]).toMatchObject({ value: 'No interval', source: 'not set anywhere' });
    expect(rows[2]).toMatchObject({ value: 'Not required', source: 'nothing asks for it' });
  });
});

describe('providerLabel', () => {
  it('distinguishes no policy, manual and managed', () => {
    expect(providerLabel(null)).toBe('No policy');
    expect(providerLabel({ mode: 'MANUAL', provider: null })).toBe('Manual');
    expect(
      providerLabel({ mode: 'MANAGED', provider: 'mock' }, [
        { key: 'mock', name: 'Mock provider' },
      ]),
    ).toBe('Mock provider');
    expect(providerLabel({ mode: 'MANAGED', provider: 'other' })).toBe('other');
  });
});

describe('buildProviderConfig', () => {
  const settings: RotationProviderInfo['settings'] = [
    { key: 'failAt', label: 'Fail at', type: 'choice', choices: ['create'], required: false },
    { key: 'failTimes', label: 'Times', type: 'number', choices: [], required: false },
    { key: 'overlap', label: 'Overlap', type: 'boolean', choices: [], required: false },
    { key: 'note', label: 'Note', type: 'string', choices: [], required: false },
  ];

  it('types each setting and leaves blank ones out', () => {
    expect(
      buildProviderConfig(settings, {
        failAt: 'create',
        failTimes: '2',
        overlap: 'false',
        note: '',
      }),
    ).toEqual({ failAt: 'create', failTimes: 2, overlap: false });
  });

  it('ignores values for settings the provider does not declare', () => {
    expect(buildProviderConfig(settings, { url: 'https://example.test' })).toEqual({});
  });
});

describe('targetResultLabel', () => {
  it('does not claim adoption for a write the provider only accepted', () => {
    expect(targetResultLabel({ status: 'SYNCED', adoption: 'NOT_VERIFIABLE' }).label).toBe(
      'Accepted by the provider',
    );
    expect(targetResultLabel({ status: 'SYNCED', adoption: 'VERIFIED' }).label).toBe(
      'Accepted by the provider and verified in use',
    );
    expect(targetResultLabel({ status: 'TIMED_OUT', adoption: 'NOT_VERIFIABLE' })).toEqual({
      label: 'Timed out',
      tone: 'danger',
    });
  });
});

describe('partialSummary', () => {
  it('separates what is stored from what did not finish', () => {
    const summary = partialSummary({
      mode: 'MANAGED',
      newVersion: 4,
      errorCode: 'ROTATION_SYNC_INCOMPLETE',
      external: { ...EXTERNAL, created: true, activated: true },
      targets: [
        {
          mappingId: ID,
          target: 'web (production)',
          jobId: null,
          status: 'SYNCED',
          adoption: 'NOT_VERIFIABLE',
          errorCode: null,
        },
        {
          mappingId: ID,
          target: 'api (production)',
          jobId: null,
          status: 'FAILED',
          adoption: 'NOT_VERIFIABLE',
          errorCode: 'PROVIDER_ERROR',
        },
      ],
    });
    expect(summary.done).toEqual([
      'The new value is stored as version 4 and is the current version.',
      'web (production): accepted by the provider.',
      'The provider confirmed the replacement is active.',
    ]);
    expect(summary.notDone).toEqual([
      'api (production) was not synchronised (failed).',
      'The previous credential was not confirmed revoked. It may still work at the provider.',
    ]);
  });

  it('reports nothing about a provider for a manual credential', () => {
    const summary = partialSummary({
      mode: 'MANUAL',
      newVersion: null,
      errorCode: null,
      external: EXTERNAL,
      targets: [],
    });
    expect(summary.done).toEqual(['The new value is stored and is the current version.']);
    expect(summary.notDone).toEqual([]);
  });
});

describe('lifecycleQueryFromParams', () => {
  it('leaves credentials without a policy out by default', () => {
    expect(lifecycleQueryFromParams({})).toEqual({ page: 1, pageSize: 20, managedOnly: 'true' });
  });

  it('maps every filter in the URL to the API query', () => {
    expect(
      lifecycleQueryFromParams({
        status: 'EXPIRING_SOON',
        projectId: ID,
        environmentId: ID,
        provider: 'mock',
        q: ' TOKEN ',
        unmanaged: '1',
        page: '3',
      }),
    ).toEqual({
      page: 3,
      pageSize: 20,
      status: 'EXPIRING_SOON',
      projectId: ID,
      environmentId: ID,
      provider: 'mock',
      q: 'TOKEN',
      managedOnly: 'false',
    });
  });

  it('drops values the API would refuse', () => {
    expect(
      lifecycleQueryFromParams({
        status: 'BROKEN',
        projectId: 'not-an-id',
        page: '-4',
        q: ['a', 'b'],
        unmanaged: 'yes',
      }),
    ).toEqual({ page: 1, pageSize: 20, managedOnly: 'true' });
  });
});

describe('alert filters', () => {
  it('maps the URL to the alert query', () => {
    expect(
      alertQueryFromParams({
        status: 'OPEN',
        severity: 'HIGH',
        kind: 'SIGNAL',
        type: 'access.large_exports',
        mine: '1',
        page: '2',
      }),
    ).toEqual({
      page: 2,
      pageSize: 20,
      status: 'OPEN',
      severity: 'HIGH',
      kind: 'SIGNAL',
      type: 'access.large_exports',
      assignedToMe: 'true',
    });
  });

  it('drops unknown values', () => {
    expect(alertQueryFromParams({ status: 'CLOSED', type: 'made.up', mine: 'true' })).toEqual({
      page: 1,
      pageSize: 20,
    });
  });

  it('accepts only a well formed alert id', () => {
    expect(alertIdFromParams({ alert: ID })).toBe(ID);
    expect(alertIdFromParams({ alert: '../etc' })).toBeUndefined();
    expect(alertIdFromParams({})).toBeUndefined();
  });

  it('offers 7, 30 and 90 days and falls back to 7', () => {
    expect(summaryDaysFromParams({ days: '30' })).toBe(30);
    expect(summaryDaysFromParams({ days: '90' })).toBe(90);
    expect(summaryDaysFromParams({ days: '365' })).toBe(7);
    expect(summaryDaysFromParams({})).toBe(7);
  });
});

describe('alert wording', () => {
  it('words a signal as a reason to look', () => {
    expect(alertKindExplanation('SIGNAL')).toContain('a reason to look, not proof');
    expect(alertKindExplanation('EVENT')).toBe('Something that happened and was recorded.');
  });

  it('lists only the facts an alert carries', () => {
    const detail: SecurityAlert['detail'] = {
      count: 31,
      threshold: 30,
      windowMinutes: 10,
      secretKey: null,
      errorCode: null,
      daysLeft: null,
      serviceIdentityId: null,
    };
    expect(alertFacts(detail)).toEqual([
      { name: 'Events counted', value: '31' },
      { name: 'Threshold', value: '30' },
      { name: 'Window', value: '10 minutes' },
    ]);
    expect(
      alertFacts({
        ...detail,
        count: null,
        threshold: null,
        windowMinutes: null,
        secretKey: 'API_TOKEN',
        errorCode: 'ROTATION_PROVIDER_FAILED',
        daysLeft: 3,
      }),
    ).toEqual([
      { name: 'Credential', value: 'API_TOKEN' },
      { name: 'Error code', value: 'ROTATION_PROVIDER_FAILED' },
      { name: 'Days left', value: '3' },
    ]);
  });

  it('formats a window in its largest whole unit', () => {
    expect(formatWindow(1)).toBe('1 minute');
    expect(formatWindow(15)).toBe('15 minutes');
    expect(formatWindow(60)).toBe('1 hour');
    expect(formatWindow(120)).toBe('2 hours');
    expect(formatWindow(1440)).toBe('1 day');
    expect(formatWindow(90)).toBe('90 minutes');
  });
});

describe('seriesRows', () => {
  it('totals the series and scales bars to the busiest day', () => {
    expect(
      seriesRows([
        { day: '2026-12-01', count: 2 },
        { day: '2026-12-03', count: 8 },
        { day: '2026-12-02', count: 0 },
      ]),
    ).toEqual({
      total: 10,
      rows: [
        { day: '2026-12-03', count: 8, percent: 100 },
        { day: '2026-12-01', count: 2, percent: 25 },
      ],
    });
  });

  it('has no rows when nothing was counted', () => {
    expect(seriesRows([])).toEqual({ total: 0, rows: [] });
  });
});
