import type { SecuritySummary } from '@envvault/shared';
import { Activity, ArrowRight } from 'lucide-react';
import Link from 'next/link';
import { StatusBadge } from '@/components/feedback/status-badge';
import { ALERT_SEVERITY } from '@/features/lifecycle/format';
import { ACTIVITY_SERIES, activityDays, activityTotals } from './activity';
import { ActivityChart } from './activity-chart';

const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'] as const;

/**
 * What happened to secrets over the window, per day, and how many alerts are
 * unresolved by severity. `summary` is null when the caller may not read it or it
 * could not be loaded; the frame then says so and draws nothing.
 */
export function ActivityPanel({
  workspaceId,
  summary,
}: {
  workspaceId: string;
  summary: SecuritySummary | null;
}) {
  const days = summary ? activityDays(summary) : [];
  const totals = activityTotals(days);
  const any = ACTIVITY_SERIES.some((series) => totals[series.key] > 0);
  const openBySeverity = summary
    ? SEVERITIES.map((severity) => ({ severity, count: summary.alerts.bySeverity[severity] }))
    : [];
  const mostOpen = Math.max(1, ...openBySeverity.map((row) => row.count));

  return (
    <section
      aria-labelledby="security-activity"
      data-testid="overview-activity"
      className="card-lit grid min-w-0 gap-px overflow-hidden rounded-lg border bg-border lg:grid-cols-[2fr_1fr]"
    >
      <div className="flex min-w-0 flex-col gap-4 bg-surface p-4">
        <div className="flex items-center gap-2">
          <Activity aria-hidden="true" className="size-4 shrink-0 text-brand" />
          <h2 id="security-activity" className="text-sm font-semibold">
            Security activity
          </h2>
          {summary ? (
            <span className="font-mono text-xs text-muted-foreground">
              last {summary.days} days
            </span>
          ) : null}
          <Link
            href={`/workspaces/${workspaceId}/security/monitoring`}
            className="focus-ring ml-auto inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground"
          >
            Monitoring
            <ArrowRight aria-hidden="true" className="size-3.5" />
          </Link>
        </div>
        {summary === null ? (
          <p className="py-6 text-sm text-muted-foreground">
            Activity is shown to people who can read the audit log.
          </p>
        ) : (
          <>
            <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {ACTIVITY_SERIES.map((series) => (
                <div key={series.key} className="flex flex-col gap-0.5">
                  <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span
                      aria-hidden="true"
                      className="size-2 rounded-xs"
                      style={{ background: series.color }}
                    />
                    {series.label}
                  </dt>
                  <dd
                    className="font-mono text-xl font-semibold tabular-nums"
                    data-testid={`activity-${series.key}`}
                  >
                    {totals[series.key]}
                  </dd>
                </div>
              ))}
            </dl>
            {any ? (
              <>
                <ActivityChart days={days} />
                {/* A table ignores the clip of the screen reader class, so its wrapper carries it. */}
                <div className="sr-only">
                  <table>
                    <caption>Security activity per day</caption>
                    <thead>
                      <tr>
                        <th scope="col">Day</th>
                        {ACTIVITY_SERIES.map((series) => (
                          <th key={series.key} scope="col">
                            {series.label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {days.map((day) => (
                        <tr key={day.day}>
                          <th scope="row">{day.day}</th>
                          {ACTIVITY_SERIES.map((series) => (
                            <td key={series.key}>{day[series.key]}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <p className="py-6 text-sm text-muted-foreground">
                No reveal, export, denied request or rotation failure was recorded in this window.
              </p>
            )}
          </>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-4 bg-surface p-4">
        <h3 className="text-sm font-semibold">Unresolved alerts by severity</h3>
        {summary === null ? (
          <p className="text-sm text-muted-foreground">Not available with your role.</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {openBySeverity.map(({ severity, count }) => (
              <li key={severity} className="flex items-center gap-3">
                <span className="w-20 shrink-0">
                  <StatusBadge {...ALERT_SEVERITY[severity]} />
                </span>
                <span
                  aria-hidden="true"
                  className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"
                >
                  <span
                    className="block h-full rounded-full bg-brand"
                    style={{ width: `${String((count / mostOpen) * 100)}%` }}
                  />
                </span>
                <span className="w-8 shrink-0 text-right font-mono text-sm tabular-nums">
                  {count}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
