'use client';

import {
  ALERT_KINDS,
  ALERT_SEVERITIES,
  ALERT_STATUSES,
  ALERT_TYPES,
  type AlertSeverity,
  DETECTION_RULE_LIMITS,
  type DetectionRule,
  type SecurityAlert,
  type SecurityAlertList,
  type SecuritySummary,
} from '@envvault/shared';
import { BellOff, SearchX } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useId, useState, useTransition } from 'react';
import { type DataTableColumn, DataTable } from '@/components/data/data-table';
import { Pagination } from '@/components/data/pagination';
import { ResponsiveModal } from '@/components/feedback/responsive-modal';
import { EmptyState, ErrorState } from '@/components/feedback/states';
import { StatusBadge } from '@/components/feedback/status-badge';
import { notify } from '@/components/feedback/toast';
import { FormField } from '@/components/forms/form-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SwitchField } from '@/components/ui/switch';
import { NativeSelect } from '@/components/ui/textarea';
import { personName, when } from '@/features/collaboration/format';
import { cn } from '@/lib/utils';
import { updateDetectionRuleAction, updateSecurityAlertAction } from './actions';
import {
  ALERT_KIND_LABELS,
  ALERT_SEVERITY,
  ALERT_STATUS,
  ALERT_TYPE_LABELS,
  alertFacts,
  alertKindExplanation,
  credentialHref,
  formatWindow,
  rotationHref,
  SERIES,
  seriesRows,
  SUMMARY_DAY_CHOICES,
} from './format';
import { ProtectedMark, Section } from './parts';

const numberFormat = new Intl.NumberFormat('en');

export interface MemberChoice {
  /** Membership id, which is what an assignment takes. */
  id: string;
  user: { id: string; email: string; displayName: string | null };
}

function Tile({ id, label, value }: { id: string; label: string; value: number }) {
  return (
    <div className="flex flex-col-reverse gap-1 bg-surface px-4 py-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className="text-xl font-semibold tracking-tight tabular-nums"
        data-testid={`alerts-${id}`}
      >
        {numberFormat.format(value)}
      </dd>
    </div>
  );
}

function SeriesTable({ title, series }: { title: string; series: SecuritySummary['denied'] }) {
  const { total, rows } = seriesRows(series);
  return (
    <div className="flex flex-col gap-2 rounded-lg border bg-surface p-4">
      <div className="flex items-baseline justify-between gap-2">
        <h4 className="text-sm font-semibold">{title}</h4>
        <span className="text-sm tabular-nums">
          {numberFormat.format(total)} <span className="text-xs text-muted-foreground">total</span>
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">None recorded in this period.</p>
      ) : (
        <div className="max-h-56 overflow-y-auto" tabIndex={0} role="region" aria-label={title}>
          <table className="w-full border-collapse text-sm">
            <caption className="sr-only">{title} per day. Days without any are not listed.</caption>
            <thead className="sr-only">
              <tr>
                <th scope="col">Day</th>
                <th scope="col">Count</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.day}>
                  <th
                    scope="row"
                    className="w-24 py-0.5 pr-2 text-left font-normal whitespace-nowrap"
                  >
                    {row.day}
                  </th>
                  <td className="py-0.5">
                    <span className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="h-2 min-w-0.5 rounded-sm bg-brand"
                        style={{ width: `${String(Math.max(2, row.percent * 0.8))}%` }}
                      />
                      <span className="tabular-nums">{numberFormat.format(row.count)}</span>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function AlertPanel({
  workspaceId,
  alert,
  members,
  onClose,
}: {
  workspaceId: string;
  alert: SecurityAlert;
  members: readonly MemberChoice[];
  onClose: () => void;
}) {
  const router = useRouter();
  const assignId = useId();
  const [pending, setPending] = useState(false);
  const current = members.find((m) => m.user.id === alert.assignee?.id)?.id ?? '';
  const [assignee, setAssignee] = useState(current);
  const status = ALERT_STATUS[alert.status];
  const severity = ALERT_SEVERITY[alert.severity];
  const facts = alertFacts(alert.detail);
  const open = alert.status !== 'RESOLVED';

  async function change(input: Parameters<typeof updateSecurityAlertAction>[2], done: string) {
    setPending(true);
    try {
      const result = await updateSecurityAlertAction(workspaceId, alert.id, input);
      if (result.ok) {
        notify.success(done);
        router.refresh();
      } else {
        notify.error(result.message);
        if (result.code === 'ALERT_ALREADY_RESOLVED') router.refresh();
      }
    } finally {
      setPending(false);
    }
  }

  const related =
    alert.project && alert.environment
      ? alert.rotationId
        ? {
            href: rotationHref(
              workspaceId,
              alert.project.id,
              alert.environment.id,
              alert.rotationId,
            ),
            label: 'View the rotation',
          }
        : alert.secretId
          ? {
              href: credentialHref(
                workspaceId,
                alert.project.id,
                alert.environment.id,
                alert.secretId,
              ),
              label: 'View the credential',
            }
          : null
      : null;

  return (
    <ResponsiveModal
      open
      variant="drawer"
      onOpenChange={(next) => {
        if (!next && !pending) onClose();
      }}
      title={alert.title}
      description={alertKindExplanation(alert.kind)}
    >
      <div className="flex flex-col gap-4" data-testid="alert-panel">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone={status.tone} label={status.label} data-testid="alert-status" />
          <StatusBadge tone={severity.tone} label={`${severity.label} severity`} dot={false} />
          <StatusBadge tone="neutral" label={ALERT_KIND_LABELS[alert.kind]} dot={false} />
        </div>
        <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-2 text-sm">
          <dt className="text-muted-foreground">Type</dt>
          <dd>{ALERT_TYPE_LABELS[alert.type]}</dd>
          {facts.map((fact) => (
            <div key={fact.name} className="contents">
              <dt className="text-muted-foreground">{fact.name}</dt>
              <dd className="break-all">{fact.value}</dd>
            </div>
          ))}
          {alert.project ? (
            <>
              <dt className="text-muted-foreground">Where</dt>
              <dd className="flex flex-wrap items-center gap-1">
                {alert.project.name}
                {alert.environment ? `, ${alert.environment.name}` : ''}
                {alert.environment?.isProtected ? <ProtectedMark /> : null}
              </dd>
            </>
          ) : null}
          {alert.subject ? (
            <>
              <dt className="text-muted-foreground">Activity by</dt>
              <dd>{personName(alert.subject)}</dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">Seen</dt>
          <dd>
            {alert.occurrences} {alert.occurrences === 1 ? 'time' : 'times'}, first{' '}
            {when(alert.firstSeenAt)}, last {when(alert.lastSeenAt)}
          </dd>
          <dt className="text-muted-foreground">Assigned to</dt>
          <dd data-testid="alert-assignee">
            {alert.assignee ? personName(alert.assignee) : 'Nobody'}
          </dd>
          {alert.acknowledgedAt ? (
            <>
              <dt className="text-muted-foreground">Acknowledged</dt>
              <dd>
                {when(alert.acknowledgedAt)}
                {alert.acknowledgedBy ? ` by ${personName(alert.acknowledgedBy)}` : ''}
              </dd>
            </>
          ) : null}
          {alert.escalatedAt ? (
            <>
              <dt className="text-muted-foreground">Escalated</dt>
              <dd>{when(alert.escalatedAt)}</dd>
            </>
          ) : null}
          {alert.resolvedAt ? (
            <>
              <dt className="text-muted-foreground">Resolved</dt>
              <dd>{when(alert.resolvedAt)}</dd>
            </>
          ) : null}
        </dl>
        {related ? (
          <Link
            href={related.href}
            className="focus-ring w-fit rounded-sm text-sm font-medium underline"
          >
            {related.label}
          </Link>
        ) : null}
        {alert.can.manage && open ? (
          <div className="flex flex-col gap-3 border-t pt-4">
            <div className="flex flex-wrap gap-2">
              {alert.status === 'OPEN' ? (
                <Button
                  variant="outline"
                  disabled={pending}
                  onClick={() => {
                    void change({ status: 'ACKNOWLEDGED' }, 'Alert acknowledged.');
                  }}
                >
                  Acknowledge
                </Button>
              ) : null}
              <Button
                disabled={pending}
                onClick={() => {
                  void change({ status: 'RESOLVED' }, 'Alert resolved.');
                }}
              >
                Resolve
              </Button>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <div className="flex min-w-48 flex-1 flex-col gap-1.5">
                <label htmlFor={assignId} className="text-sm leading-none font-medium">
                  Assign to
                </label>
                <NativeSelect
                  id={assignId}
                  value={assignee}
                  disabled={pending}
                  onChange={(e) => {
                    setAssignee(e.target.value);
                  }}
                >
                  <option value="">Nobody</option>
                  {members.map((member) => (
                    <option key={member.id} value={member.id}>
                      {personName(member.user)}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <Button
                variant="outline"
                disabled={pending || assignee === current}
                onClick={() => {
                  void change(
                    { assigneeMembershipId: assignee === '' ? null : assignee },
                    assignee === '' ? 'Alert unassigned.' : 'Alert assigned.',
                  );
                }}
              >
                Save assignee
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </ResponsiveModal>
  );
}

function RuleDialog({
  workspaceId,
  rule,
  onOpenChange,
}: {
  workspaceId: string;
  rule: DetectionRule;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const formId = useId();
  const [enabled, setEnabled] = useState(rule.enabled);
  const [threshold, setThreshold] = useState(String(rule.threshold));
  const [windowMinutes, setWindowMinutes] = useState(String(rule.windowMinutes));
  const [severity, setSeverity] = useState<AlertSeverity>(rule.severity);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | undefined>();
  const [pending, setPending] = useState(false);

  async function submit(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    const found: Record<string, string> = {};
    if (!/^\d{1,5}$/.test(threshold.trim())) found.threshold = 'Use a whole number.';
    if (!/^\d{1,4}$/.test(windowMinutes.trim())) found.windowMinutes = 'Use a whole number.';
    if (Object.keys(found).length > 0) {
      setErrors(found);
      return;
    }
    setPending(true);
    setErrors({});
    setFormError(undefined);
    try {
      const result = await updateDetectionRuleAction(workspaceId, rule.key, {
        enabled,
        threshold: Number(threshold),
        windowMinutes: Number(windowMinutes),
        severity,
      });
      if (result.ok) {
        notify.success(result.message ?? 'Saved.');
        onOpenChange(false);
        router.refresh();
        return;
      }
      setErrors(result.fieldErrors ?? {});
      if (!result.fieldErrors) setFormError(result.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <ResponsiveModal
      open
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
      title={`Edit rule: ${rule.title}`}
      description={rule.description}
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => {
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={pending} aria-busy={pending}>
            {pending ? 'Saving…' : 'Save rule'}
          </Button>
        </>
      }
    >
      <form id={formId} className="flex flex-col gap-4" noValidate onSubmit={(e) => void submit(e)}>
        {formError ? (
          <p role="alert" className="text-sm text-danger">
            {formError}
          </p>
        ) : null}
        <SwitchField
          checked={enabled}
          onCheckedChange={setEnabled}
          label="Enabled"
          description="A disabled rule raises no alerts."
        />
        <FormField
          label="Threshold"
          required
          error={errors.threshold}
          description={`Events by one actor inside the window before an alert is raised. From ${String(DETECTION_RULE_LIMITS.minThreshold)} to ${numberFormat.format(DETECTION_RULE_LIMITS.maxThreshold)}.`}
        >
          {(control) => (
            <Input
              {...control}
              inputMode="numeric"
              value={threshold}
              onChange={(e) => {
                setThreshold(e.target.value);
              }}
            />
          )}
        </FormField>
        <FormField
          label="Window in minutes"
          required
          error={errors.windowMinutes}
          description={`From ${String(DETECTION_RULE_LIMITS.minWindowMinutes)} to ${numberFormat.format(DETECTION_RULE_LIMITS.maxWindowMinutes)}.`}
        >
          {(control) => (
            <Input
              {...control}
              inputMode="numeric"
              value={windowMinutes}
              onChange={(e) => {
                setWindowMinutes(e.target.value);
              }}
            />
          )}
        </FormField>
        <FormField label="Severity" error={errors.severity}>
          {(control) => (
            <NativeSelect
              {...control}
              value={severity}
              onChange={(e) => {
                setSeverity(e.target.value as AlertSeverity);
              }}
            >
              {ALERT_SEVERITIES.map((value) => (
                <option key={value} value={value}>
                  {ALERT_SEVERITY[value].label}
                </option>
              ))}
            </NativeSelect>
          )}
        </FormField>
      </form>
    </ResponsiveModal>
  );
}

export interface SecurityMonitoringProps {
  workspaceId: string;
  days: number;
  /** Null when the summary could not be loaded. */
  summary: SecuritySummary | null;
  /** Null when the alerts could not be loaded. */
  alerts: SecurityAlertList | null;
  /** Null when the rules could not be loaded. */
  rules: readonly DetectionRule[] | null;
  /** The alert named in the URL, when it exists and the reader may see it. */
  selected: SecurityAlert | null;
  /** True when the URL names an alert that could not be loaded. */
  selectedMissing: boolean;
  members: readonly MemberChoice[];
  canManage: boolean;
}

/**
 * Alerts, daily activity counts and detection rules of a workspace. Every
 * number comes from the API. A signal is worded as a reason to look, because
 * crossing a threshold proves nothing about the person it names.
 */
export function SecurityMonitoring({
  workspaceId,
  days,
  summary,
  alerts,
  rules,
  selected,
  selectedMissing,
  members,
  canManage,
}: SecurityMonitoringProps) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [loading, startTransition] = useTransition();
  const [editing, setEditing] = useState<DetectionRule | null>(null);
  // The box answers at once; the list follows when the navigation lands.
  const [mine, setMine] = useState(params.get('mine') === '1');
  const filtered = ['status', 'severity', 'kind', 'type', 'mine'].some((key) =>
    Boolean(params.get(key)),
  );

  function hrefWith(changes: Record<string, string | null>): string {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === '') next.delete(key);
      else next.set(key, value);
    }
    if (!('page' in changes) && !('alert' in changes) && !('days' in changes)) next.delete('page');
    return `${pathname}${next.size ? `?${next.toString()}` : ''}`;
  }

  function update(changes: Record<string, string | null>) {
    startTransition(() => {
      router.replace(hrefWith(changes), { scroll: false });
    });
  }

  const columns: DataTableColumn<SecurityAlert>[] = [
    {
      id: 'title',
      header: 'Alert',
      isRowHeader: true,
      className: 'min-w-56',
      cell: (alert) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <Link
            href={hrefWith({ alert: alert.id })}
            scroll={false}
            className="focus-ring rounded-sm text-sm font-medium hover:underline"
          >
            {alert.title}
          </Link>
          <span className="text-xs text-muted-foreground">
            {ALERT_TYPE_LABELS[alert.type]} · {ALERT_KIND_LABELS[alert.kind]}
            {alert.kind === 'SIGNAL' ? ', a reason to look' : ''}
          </span>
        </div>
      ),
    },
    {
      id: 'severity',
      header: 'Severity',
      cell: (alert) => (
        <StatusBadge
          tone={ALERT_SEVERITY[alert.severity].tone}
          label={ALERT_SEVERITY[alert.severity].label}
          dot={false}
        />
      ),
    },
    {
      id: 'status',
      header: 'Status',
      cell: (alert) => (
        <StatusBadge
          tone={ALERT_STATUS[alert.status].tone}
          label={ALERT_STATUS[alert.status].label}
        />
      ),
    },
    {
      id: 'where',
      header: 'Where',
      hideBelow: 'md',
      cell: (alert) =>
        alert.project ? (
          <span className="flex flex-col text-sm">
            <span className="flex items-center gap-1">
              {alert.environment?.name ?? 'Whole project'}
              {alert.environment?.isProtected ? <ProtectedMark /> : null}
            </span>
            <span className="text-muted-foreground">{alert.project.name}</span>
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">Workspace</span>
        ),
    },
    {
      id: 'assignee',
      header: 'Assigned to',
      hideBelow: 'lg',
      cell: (alert) => (
        <span className="text-sm">
          {alert.assignee ? (
            personName(alert.assignee)
          ) : (
            <span className="text-muted-foreground">Nobody</span>
          )}
        </span>
      ),
    },
    {
      id: 'lastSeen',
      header: 'Last seen',
      hideBelow: 'md',
      cell: (alert) => (
        <span className="text-xs whitespace-nowrap text-muted-foreground">
          {when(alert.lastSeenAt)}
        </span>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold tracking-tight">Security Monitoring</h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Alerts and activity counts from the audit log and the rotation history. Signals mark
          patterns worth a look. They are not findings about anyone.
        </p>
      </div>

      {summary ? (
        <dl
          aria-label="Alert counts"
          className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-4 lg:grid-cols-8"
        >
          <Tile id="open" label="Open" value={summary.alerts.open} />
          <Tile id="acknowledged" label="Acknowledged" value={summary.alerts.acknowledged} />
          <Tile id="resolved" label="Resolved" value={summary.alerts.resolved} />
          {ALERT_SEVERITIES.map((severity) => (
            <Tile
              key={severity}
              id={`severity-${severity.toLowerCase()}`}
              label={`${ALERT_SEVERITY[severity].label} severity`}
              value={summary.alerts.bySeverity[severity]}
            />
          ))}
        </dl>
      ) : (
        <p
          role="alert"
          className="rounded-lg border bg-surface px-4 py-3 text-sm text-muted-foreground"
        >
          The summary could not be loaded.
        </p>
      )}

      <section aria-labelledby="activity-heading" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="activity-heading" className="text-sm font-semibold">
            Activity per day
          </h3>
          <nav aria-label="Period" className="flex gap-1">
            {SUMMARY_DAY_CHOICES.map((choice) => (
              <Link
                key={choice}
                href={hrefWith({ days: choice === 7 ? null : String(choice) })}
                scroll={false}
                aria-current={choice === days ? 'true' : undefined}
                className={cn(
                  'focus-ring rounded-md px-2.5 py-1 text-xs transition-colors',
                  choice === days
                    ? 'bg-accent font-medium text-foreground'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                {choice} days
              </Link>
            ))}
          </nav>
        </div>
        {summary ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {SERIES.map((series) => (
                <SeriesTable key={series.key} title={series.title} series={summary[series.key]} />
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              Counted over the last {summary.days} days, in UTC. Days without events are not listed.
              Generated {when(summary.generatedAt)}.
            </p>
          </>
        ) : null}
      </section>

      <section aria-labelledby="alerts-heading" className="flex flex-col gap-3">
        <h3 id="alerts-heading" className="text-sm font-semibold">
          Alerts
        </h3>
        {selectedMissing ? (
          <p role="alert" className="rounded-md border px-3 py-2 text-sm text-muted-foreground">
            That alert does not exist or is no longer available.
          </p>
        ) : null}
        <div aria-busy={loading} className={cn('transition-opacity', loading && 'opacity-60')}>
          <DataTable
            caption="Security alerts"
            columns={columns}
            data={alerts?.items ?? []}
            getRowId={(alert) => alert.id}
            pageSize={false}
            status={alerts ? 'ready' : 'error'}
            emptyState={
              filtered ? (
                <EmptyState
                  icon={SearchX}
                  title="No matching alerts"
                  description="Try other filters."
                  action={
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setMine(false);
                        update({
                          status: null,
                          severity: null,
                          kind: null,
                          type: null,
                          mine: null,
                        });
                      }}
                    >
                      Clear filters
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  icon={BellOff}
                  title="No alerts"
                  description="Nothing has been raised in this workspace."
                />
              )
            }
            errorState={
              <ErrorState
                title="Alerts could not be loaded"
                description="The list is unavailable right now. Nothing has changed."
                onRetry={() => {
                  router.refresh();
                }}
              />
            }
            toolbar={
              <>
                <NativeSelect
                  aria-label="Status"
                  value={params.get('status') ?? ''}
                  className="h-control-sm w-auto"
                  onChange={(e) => {
                    update({ status: e.target.value || null });
                  }}
                >
                  <option value="">All statuses</option>
                  {ALERT_STATUSES.map((status) => (
                    <option key={status} value={status}>
                      {ALERT_STATUS[status].label}
                    </option>
                  ))}
                </NativeSelect>
                <NativeSelect
                  aria-label="Severity"
                  value={params.get('severity') ?? ''}
                  className="h-control-sm w-auto"
                  onChange={(e) => {
                    update({ severity: e.target.value || null });
                  }}
                >
                  <option value="">All severities</option>
                  {ALERT_SEVERITIES.map((severity) => (
                    <option key={severity} value={severity}>
                      {ALERT_SEVERITY[severity].label}
                    </option>
                  ))}
                </NativeSelect>
                <NativeSelect
                  aria-label="Kind"
                  value={params.get('kind') ?? ''}
                  className="h-control-sm w-auto"
                  onChange={(e) => {
                    update({ kind: e.target.value || null });
                  }}
                >
                  <option value="">Signals and events</option>
                  {ALERT_KINDS.map((kind) => (
                    <option key={kind} value={kind}>
                      {ALERT_KIND_LABELS[kind]}
                    </option>
                  ))}
                </NativeSelect>
                <NativeSelect
                  aria-label="Type"
                  value={params.get('type') ?? ''}
                  className="h-control-sm w-auto"
                  onChange={(e) => {
                    update({ type: e.target.value || null });
                  }}
                >
                  <option value="">All types</option>
                  {ALERT_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {ALERT_TYPE_LABELS[type]}
                    </option>
                  ))}
                </NativeSelect>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4"
                    checked={mine}
                    onChange={(e) => {
                      setMine(e.target.checked);
                      update({ mine: e.target.checked ? '1' : null });
                    }}
                  />
                  Assigned to me
                </label>
              </>
            }
          />
        </div>
        {alerts && alerts.total > alerts.pageSize ? (
          <Pagination
            page={alerts.page}
            pageCount={Math.ceil(alerts.total / alerts.pageSize)}
            totalItems={alerts.total}
            pageSize={alerts.pageSize}
            onPageChange={(page) => {
              update({ page: page === 1 ? null : String(page) });
            }}
          />
        ) : null}
      </section>

      <Section title="Detection rules">
        {rules === null ? (
          <p role="alert" className="text-sm text-muted-foreground">
            The detection rules could not be loaded.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <caption className="pb-2 text-left text-xs text-muted-foreground">
                Each rule counts audit events of one actor inside a window. A match raises a signal.
              </caption>
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Rule
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    State
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Threshold
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Window
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Severity
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    Settings
                  </th>
                  {canManage ? (
                    <th scope="col" className="py-1.5 text-right font-medium">
                      Actions
                    </th>
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {rules.map((rule) => (
                  <tr key={rule.key} className="border-b align-top last:border-b-0">
                    <th scope="row" className="min-w-48 py-2 pr-3 text-left font-normal">
                      <span className="font-medium">{rule.title}</span>
                      <span className="block text-xs text-muted-foreground">
                        {rule.description}
                      </span>
                    </th>
                    <td className="py-2 pr-3">
                      <StatusBadge
                        tone={rule.enabled ? 'success' : 'neutral'}
                        label={rule.enabled ? 'Enabled' : 'Disabled'}
                      />
                    </td>
                    <td
                      className="py-2 pr-3 tabular-nums"
                      data-testid={`rule-threshold-${rule.key}`}
                    >
                      {numberFormat.format(rule.threshold)}
                    </td>
                    <td className="py-2 pr-3 whitespace-nowrap">
                      {formatWindow(rule.windowMinutes)}
                    </td>
                    <td className="py-2 pr-3">
                      <StatusBadge
                        tone={ALERT_SEVERITY[rule.severity].tone}
                        label={ALERT_SEVERITY[rule.severity].label}
                        dot={false}
                      />
                    </td>
                    <td className="py-2 pr-3">
                      <StatusBadge
                        tone={rule.customized ? 'info' : 'neutral'}
                        label={rule.customized ? 'Customized' : 'Default'}
                        dot={false}
                      />
                    </td>
                    {canManage ? (
                      <td className="py-2 text-right">
                        <Button
                          size="sm"
                          variant="outline"
                          aria-label={`Edit rule ${rule.title}`}
                          onClick={() => {
                            setEditing(rule);
                          }}
                        >
                          Edit
                        </Button>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      {selected ? (
        <AlertPanel
          key={`${selected.id}:${selected.status}:${selected.assignee?.id ?? ''}`}
          workspaceId={workspaceId}
          alert={selected}
          members={members}
          onClose={() => {
            update({ alert: null });
          }}
        />
      ) : null}
      {editing ? (
        <RuleDialog
          workspaceId={workspaceId}
          rule={editing}
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
        />
      ) : null}
    </div>
  );
}
