import type { SecuritySummary } from '@envvault/shared';

export const ACTIVITY_SERIES = [
  { key: 'reveals', label: 'Reveals', color: 'var(--chart-1)' },
  { key: 'exports', label: 'Exports', color: 'var(--chart-2)' },
  { key: 'denied', label: 'Denied requests', color: 'var(--chart-3)' },
  { key: 'rotationFailures', label: 'Rotation failures', color: 'var(--chart-4)' },
] as const;

export type ActivityKey = (typeof ACTIVITY_SERIES)[number]['key'];
export type ActivityDay = { day: string } & Record<ActivityKey, number>;

const DAY_MS = 86_400_000;

/**
 * One row per calendar day (UTC) of the window, oldest first. A day the API did
 * not list is zero: nothing of that kind was recorded on it.
 */
export function activityDays(summary: SecuritySummary): ActivityDay[] {
  const end = Date.parse(summary.generatedAt);
  const lookup = (rows: SecuritySummary['reveals']) =>
    new Map(rows.map((row) => [row.day.slice(0, 10), row.count]));
  const series = {
    reveals: lookup(summary.reveals),
    exports: lookup(summary.exports),
    denied: lookup(summary.denied),
    rotationFailures: lookup(summary.rotationFailures),
  };
  return Array.from({ length: summary.days }, (_, index) => {
    const day = new Date(end - (summary.days - 1 - index) * DAY_MS).toISOString().slice(0, 10);
    return {
      day,
      reveals: series.reveals.get(day) ?? 0,
      exports: series.exports.get(day) ?? 0,
      denied: series.denied.get(day) ?? 0,
      rotationFailures: series.rotationFailures.get(day) ?? 0,
    };
  });
}

export function activityTotals(days: readonly ActivityDay[]): Record<ActivityKey, number> {
  const totals = { reveals: 0, exports: 0, denied: 0, rotationFailures: 0 };
  for (const day of days) {
    for (const { key } of ACTIVITY_SERIES) totals[key] += day[key];
  }
  return totals;
}
