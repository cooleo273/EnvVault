import type { LifecycleSummary, SecuritySummary } from '@envvault/shared';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { activityDays, activityTotals } from './activity';
import { ActivityPanel } from './activity-panel';
import { StatTiles } from './stat-tiles';

// The chart measures its box, which jsdom does not lay out. The numbers under test are outside it.
vi.mock('./activity-chart', () => ({ ActivityChart: () => <div data-testid="chart" /> }));

const WS = 'ws-1';

const summary = (over: Partial<SecuritySummary> = {}): SecuritySummary => ({
  days: 3,
  denied: [],
  reveals: [],
  exports: [],
  rotationFailures: [],
  alerts: {
    open: 0,
    acknowledged: 0,
    resolved: 0,
    bySeverity: { INFO: 0, LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 },
  },
  generatedAt: '2026-12-10T09:00:00.000Z',
  ...over,
});

describe('activityDays', () => {
  it('gives one row per day of the window, oldest first, and zero for a day the API left out', () => {
    const days = activityDays(
      summary({
        reveals: [{ day: '2026-12-09', count: 4 }],
        denied: [{ day: '2026-12-10', count: 1 }],
      }),
    );
    expect(days.map((d) => d.day)).toEqual(['2026-12-08', '2026-12-09', '2026-12-10']);
    expect(days[0]).toMatchObject({ reveals: 0, exports: 0, denied: 0, rotationFailures: 0 });
    expect(days[1]?.reveals).toBe(4);
    expect(days[2]?.denied).toBe(1);
    expect(activityTotals(days)).toEqual({
      reveals: 4,
      exports: 0,
      denied: 1,
      rotationFailures: 0,
    });
  });

  it('ignores a count outside the window', () => {
    const days = activityDays(summary({ exports: [{ day: '2026-11-01', count: 9 }] }));
    expect(activityTotals(days).exports).toBe(0);
  });
});

describe('ActivityPanel', () => {
  it('shows the totals, a chart and the same numbers as a table', () => {
    render(
      <ActivityPanel
        workspaceId={WS}
        summary={summary({ reveals: [{ day: '2026-12-09', count: 4 }] })}
      />,
    );
    expect(screen.getByTestId('activity-reveals')).toHaveTextContent('4');
    expect(screen.getByTestId('chart')).toBeInTheDocument();
    const table = screen.getByRole('table', { name: 'Security activity per day' });
    expect(within(table).getAllByRole('row')).toHaveLength(4);
  });

  it('says so and draws no chart when nothing was recorded', () => {
    render(<ActivityPanel workspaceId={WS} summary={summary()} />);
    expect(screen.queryByTestId('chart')).not.toBeInTheDocument();
    expect(screen.getByText(/No reveal, export, denied request/)).toBeInTheDocument();
  });

  it('shows no number at all to someone who may not read the audit log', () => {
    render(<ActivityPanel workspaceId={WS} summary={null} />);
    expect(screen.getByText(/people who can read the audit log/)).toBeInTheDocument();
    expect(screen.queryByTestId('activity-reveals')).not.toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('counts unresolved alerts by severity', () => {
    render(
      <ActivityPanel
        workspaceId={WS}
        summary={summary({
          alerts: {
            open: 2,
            acknowledged: 1,
            resolved: 5,
            bySeverity: { INFO: 0, LOW: 0, MEDIUM: 1, HIGH: 2, CRITICAL: 0 },
          },
        })}
      />,
    );
    const high = screen.getByText('High').closest('li');
    expect(high).toHaveTextContent('2');
  });
});

describe('StatTiles', () => {
  const lifecycle: LifecycleSummary = {
    managed: 12,
    expiringSoon: 2,
    expired: 1,
    unknownExpiry: 3,
    rotationDue: 0,
    upcomingRotations: 4,
    activeRotations: 1,
    failedRotations: 0,
    pendingApprovals: 0,
    openAlerts: 5,
    horizonDays: 7,
    generatedAt: '2026-12-10T09:00:00.000Z',
  };

  it('shows the counts as returned and keeps unknown expiry apart from expired', () => {
    render(<StatTiles workspaceId={WS} summary={lifecycle} />);
    expect(screen.getByTestId('stat-managed')).toHaveTextContent('12');
    expect(screen.getByTestId('stat-managed')).toHaveTextContent('3 with unknown expiry');
    expect(screen.getByTestId('stat-at-risk')).toHaveTextContent('3');
    expect(screen.getByTestId('stat-at-risk')).toHaveTextContent('1 expired, 2 expiring soon');
    expect(screen.getByTestId('stat-rotations')).toHaveTextContent('0 failed, 4 due in 7 days');
    expect(screen.getByTestId('stat-alerts')).toHaveAttribute(
      'href',
      '/workspaces/ws-1/security/monitoring?status=OPEN',
    );
  });
});
