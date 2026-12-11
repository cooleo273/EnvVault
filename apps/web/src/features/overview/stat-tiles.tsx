import type { LifecycleSummary } from '@envvault/shared';
import { CalendarClock, KeySquare, type LucideIcon, RefreshCw, ShieldAlert } from 'lucide-react';
import Link from 'next/link';
import { cn } from '@/lib/utils';

type Tone = 'neutral' | 'warning' | 'danger';

const TONE_CLASS: Record<Tone, string> = {
  neutral: 'text-brand',
  warning: 'text-warning',
  danger: 'text-danger',
};

interface Tile {
  id: string;
  label: string;
  value: number;
  detail: string;
  href: string;
  icon: LucideIcon;
  tone: Tone;
}

const plural = (count: number, one: string, many: string) =>
  `${String(count)} ${count === 1 ? one : many}`;

/** The four numbers a person checks first. Every one is a count the API returned as is. */
export function tilesOf(workspaceId: string, summary: LifecycleSummary): Tile[] {
  const base = `/workspaces/${workspaceId}/security`;
  const atRisk = summary.expired + summary.expiringSoon;
  return [
    {
      id: 'managed',
      label: 'Tracked credentials',
      value: summary.managed,
      detail: `${String(summary.unknownExpiry)} with unknown expiry`,
      href: `${base}/lifecycle`,
      icon: KeySquare,
      tone: 'neutral',
    },
    {
      id: 'at-risk',
      label: 'Expired or expiring',
      value: atRisk,
      detail: `${String(summary.expired)} expired, ${String(summary.expiringSoon)} expiring soon`,
      href: `${base}/lifecycle`,
      icon: CalendarClock,
      tone: summary.expired > 0 ? 'danger' : atRisk > 0 ? 'warning' : 'neutral',
    },
    {
      id: 'rotations',
      label: 'Rotations running',
      value: summary.activeRotations,
      detail: `${String(summary.failedRotations)} failed, ${String(summary.upcomingRotations)} due in ${plural(summary.horizonDays, 'day', 'days')}`,
      href: `${base}/lifecycle`,
      icon: RefreshCw,
      tone: summary.failedRotations > 0 ? 'danger' : 'neutral',
    },
    {
      id: 'alerts',
      label: 'Open alerts',
      value: summary.openAlerts,
      detail: summary.openAlerts === 0 ? 'Nothing needs a look' : 'Waiting for someone to look',
      href: `${base}/monitoring?status=OPEN`,
      icon: ShieldAlert,
      tone: summary.openAlerts > 0 ? 'warning' : 'neutral',
    },
  ];
}

export function StatTiles({
  workspaceId,
  summary,
}: {
  workspaceId: string;
  summary: LifecycleSummary;
}) {
  return (
    <ul aria-label="Workspace numbers" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {tilesOf(workspaceId, summary).map(({ id, label, value, detail, href, icon: Icon, tone }) => (
        <li key={id}>
          <Link
            href={href}
            data-testid={`stat-${id}`}
            className="card-lit focus-ring group flex h-full flex-col gap-3 rounded-lg border bg-surface p-4 transition-colors hover:border-border-strong"
          >
            <span className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                {label}
              </span>
              <Icon aria-hidden="true" className={cn('size-4 shrink-0', TONE_CLASS[tone])} />
            </span>
            <span className="font-mono text-3xl font-semibold tracking-tight tabular-nums">
              {value}
            </span>
            <span className="text-xs text-muted-foreground">{detail}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
