import type {
  ApprovalInboxItem,
  LifecycleEntry,
  SecurityAlert,
  WorkspaceDrift,
} from '@envvault/shared';
import { ArrowRight, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import type * as React from 'react';
import { RelativeTime } from '@/components/data/relative-time';
import { StatusBadge } from '@/components/feedback/status-badge';
import { operationLabel } from '@/features/collaboration/format';
import {
  ALERT_SEVERITY,
  credentialHref,
  formatDaysLeft,
  LIFECYCLE_STATUS,
} from '@/features/lifecycle/format';

/**
 * What one panel has to show. Each panel loads on its own, so one that fails or
 * is refused says so in its own frame and the others still answer.
 */
export type PanelData<T> =
  | { kind: 'ready'; items: readonly T[]; total: number }
  | { kind: 'denied'; reason: string }
  | { kind: 'error' };

interface PanelProps<T> {
  id: string;
  title: string;
  icon: LucideIcon;
  data: PanelData<T>;
  /** Where the full list lives, when there is such a page. */
  href?: string;
  /** Said when there is nothing to do. Good news, so it is worded as such. */
  clear: string;
  row: (item: T) => React.ReactNode;
  rowKey: (item: T) => string;
}

function Panel<T>({ id, title, icon: Icon, data, href, clear, row, rowKey }: PanelProps<T>) {
  let body: React.ReactNode;
  if (data.kind === 'error') {
    body = (
      <p role="alert" className="px-4 py-6 text-sm text-muted-foreground">
        This list could not be loaded. The rest of the page is current.
      </p>
    );
  } else if (data.kind === 'denied') {
    body = <p className="px-4 py-6 text-sm text-muted-foreground">{data.reason}</p>;
  } else if (data.items.length === 0) {
    body = <p className="px-4 py-6 text-sm text-muted-foreground">{clear}</p>;
  } else {
    body = (
      <ul className="divide-y">
        {data.items.map((item) => (
          <li key={rowKey(item)}>{row(item)}</li>
        ))}
      </ul>
    );
  }
  const more = data.kind === 'ready' ? data.total - data.items.length : 0;
  return (
    <section
      aria-labelledby={id}
      data-testid={`overview-${id}`}
      className="card-lit flex min-w-0 flex-col rounded-lg border bg-surface"
    >
      <div className="flex items-center gap-2 border-b px-4 py-3">
        <Icon aria-hidden="true" className="size-4 shrink-0 text-brand" />
        <h2 id={id} className="text-sm font-semibold">
          {title}
        </h2>
        {data.kind === 'ready' ? (
          <span
            className="rounded-sm border bg-surface-muted px-1.5 font-mono text-xs text-muted-foreground tabular-nums"
            data-testid={`overview-${id}-count`}
          >
            {data.total}
          </span>
        ) : null}
        {data.kind === 'denied' || !href ? null : (
          <Link
            href={href}
            className="focus-ring ml-auto inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground"
          >
            {more > 0 ? `${String(more)} more` : 'View all'}
            <span className="sr-only">: {title}</span>
            <ArrowRight aria-hidden="true" className="size-3.5" />
          </Link>
        )}
      </div>
      {body}
    </section>
  );
}

function Row({
  href,
  primary,
  secondary,
  trailing,
}: {
  href: string;
  primary: React.ReactNode;
  secondary: React.ReactNode;
  trailing: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      className="focus-ring flex items-center gap-3 px-4 py-2.5 text-sm hover:bg-accent/60"
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium">{primary}</span>
        <span className="truncate text-xs text-muted-foreground">{secondary}</span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-0.5 text-xs text-muted-foreground">
        {trailing}
      </span>
    </Link>
  );
}

const place = (project: { name: string } | null, environment: { name: string } | null) =>
  project && environment ? `${project.name} / ${environment.name}` : 'Workspace';

export function ExpiringCredentialsPanel({
  workspaceId,
  data,
  now,
  icon,
}: {
  workspaceId: string;
  data: PanelData<LifecycleEntry>;
  now: Date;
  icon: LucideIcon;
}) {
  return (
    <Panel
      id="expiring-credentials"
      title="Expiring credentials"
      icon={icon}
      data={data}
      href={`/workspaces/${workspaceId}/security/lifecycle`}
      clear="No credential with a recorded expiry is expired or about to expire."
      rowKey={(entry) => entry.secret.id}
      row={(entry) => (
        <Row
          href={credentialHref(
            workspaceId,
            entry.project.id,
            entry.environment.id,
            entry.secret.id,
          )}
          primary={<span className="font-mono">{entry.secret.key}</span>}
          secondary={place(entry.project, entry.environment)}
          trailing={
            <>
              <StatusBadge {...LIFECYCLE_STATUS[entry.status]} />
              <span>{formatDaysLeft(entry.policy?.expiresAt ?? null, now)}</span>
            </>
          }
        />
      )}
    />
  );
}

export function WaitingApprovalsPanel({
  workspaceId,
  data,
  icon,
}: {
  workspaceId: string;
  data: PanelData<ApprovalInboxItem>;
  icon: LucideIcon;
}) {
  return (
    <Panel
      id="waiting-approvals"
      title="Approvals waiting for you"
      icon={icon}
      data={data}
      href={`/workspaces/${workspaceId}/approvals`}
      clear="Nothing is waiting for your review."
      rowKey={(item) => `${item.source}:${item.id}`}
      row={(item) => (
        <Row
          href={item.link}
          primary={item.title}
          secondary={`${operationLabel(item.operation)} in ${place(item.project, item.environment)}`}
          trailing={
            <>
              <span className="tabular-nums">
                {item.approvals} of {item.requiredApprovals} approvals
              </span>
              <RelativeTime iso={item.createdAt} />
            </>
          }
        />
      )}
    />
  );
}

export function DriftPanel({
  workspaceId,
  data,
  icon,
}: {
  workspaceId: string;
  data: PanelData<WorkspaceDrift['items'][number]>;
  icon: LucideIcon;
}) {
  return (
    <Panel
      id="drift"
      title="Environments with drift"
      icon={icon}
      data={data}
      clear="No checked integration differs from its environment. Environments that were never checked are not counted."
      rowKey={(item) => item.mappingId}
      row={(item) => (
        <Row
          href={`/workspaces/${workspaceId}/projects/${item.projectId}/integrations`}
          primary={`${item.projectName} / ${item.environmentName}`}
          secondary={item.integrationName}
          trailing={
            <>
              {item.status === 'TARGET_MISSING' ? (
                <StatusBadge tone="drift-removed" label="Target missing" />
              ) : (
                <StatusBadge
                  tone="drift-modified"
                  label={`${String(item.differences)} ${item.differences === 1 ? 'difference' : 'differences'}`}
                />
              )}
              <RelativeTime iso={item.checkedAt} />
            </>
          }
        />
      )}
    />
  );
}

export function OpenAlertsPanel({
  workspaceId,
  data,
  icon,
}: {
  workspaceId: string;
  data: PanelData<SecurityAlert>;
  icon: LucideIcon;
}) {
  const base = `/workspaces/${workspaceId}/security/monitoring`;
  return (
    <Panel
      id="open-alerts"
      title="Open alerts"
      icon={icon}
      data={data}
      href={`${base}?status=OPEN`}
      clear="No alert is open."
      rowKey={(alert) => alert.id}
      row={(alert) => (
        <Row
          href={`${base}?alert=${alert.id}`}
          primary={alert.title}
          secondary={place(alert.project, alert.environment)}
          trailing={
            <>
              <StatusBadge {...ALERT_SEVERITY[alert.severity]} />
              <RelativeTime iso={alert.lastSeenAt} />
            </>
          }
        />
      )}
    />
  );
}
