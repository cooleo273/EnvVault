'use client';

import {
  LIFECYCLE_STATUSES,
  type LifecycleEntry,
  type LifecycleList,
  type LifecycleSummary,
} from '@envvault/shared';
import { KeyRound, SearchX } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';
import { type DataTableColumn, DataTable } from '@/components/data/data-table';
import { Pagination } from '@/components/data/pagination';
import { SearchInput } from '@/components/data/search-input';
import { EmptyState, ErrorState } from '@/components/feedback/states';
import { StatusBadge } from '@/components/feedback/status-badge';
import { Button } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/textarea';
import { personName } from '@/features/collaboration/format';
import { cn } from '@/lib/utils';
import { credentialHref, day, formatDaysLeft, LIFECYCLE_STATUS, providerLabel } from './format';
import { ProtectedMark } from './parts';

const numberFormat = new Intl.NumberFormat('en');

function tiles(summary: LifecycleSummary): { id: string; label: string; value: number }[] {
  return [
    { id: 'managed', label: 'With a policy', value: summary.managed },
    { id: 'expiringSoon', label: 'Expiring soon', value: summary.expiringSoon },
    { id: 'expired', label: 'Expired', value: summary.expired },
    { id: 'unknownExpiry', label: 'Unknown expiry', value: summary.unknownExpiry },
    { id: 'rotationDue', label: 'Rotation due', value: summary.rotationDue },
    {
      id: 'upcomingRotations',
      label: `Rotations in the next ${String(summary.horizonDays)} days`,
      value: summary.upcomingRotations,
    },
    { id: 'activeRotations', label: 'Rotations under way', value: summary.activeRotations },
    { id: 'failedRotations', label: 'Failed rotations', value: summary.failedRotations },
    { id: 'pendingApprovals', label: 'Awaiting approval', value: summary.pendingApprovals },
    { id: 'openAlerts', label: 'Open alerts', value: summary.openAlerts },
  ];
}

function SummaryTiles({ summary }: { summary: LifecycleSummary | null }) {
  if (!summary) {
    return (
      <p
        role="alert"
        className="rounded-lg border bg-surface px-4 py-3 text-sm text-muted-foreground"
      >
        The summary could not be loaded.
      </p>
    );
  }
  return (
    <dl
      aria-label="Lifecycle summary"
      className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-3 lg:grid-cols-5"
    >
      {tiles(summary).map((tile) => (
        <div key={tile.id} className="flex flex-col-reverse gap-1 bg-surface px-4 py-3">
          <dt className="text-xs text-muted-foreground">{tile.label}</dt>
          <dd
            className="text-xl font-semibold tracking-tight tabular-nums"
            data-testid={`summary-${tile.id}`}
          >
            {numberFormat.format(tile.value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export interface LifecycleDashboardProps {
  workspaceId: string;
  /** Null when the summary could not be loaded. */
  summary: LifecycleSummary | null;
  /** Null when the list could not be loaded. */
  list: LifecycleList | null;
  projects: readonly { id: string; name: string }[];
  /** Environments of the chosen project; empty until one is chosen. */
  environments: readonly { id: string; name: string }[];
  providers: readonly { key: string; name: string; available?: boolean }[];
  /** Server time the page was built at, so day counts match on both sides of hydration. */
  now: string;
}

/**
 * Lifecycle overview: counts from the API and one page of credentials. Every
 * filter lives in the URL, so a view can be shared and survives a reload.
 */
export function LifecycleDashboard({
  workspaceId,
  summary,
  list,
  projects,
  environments,
  providers,
  now,
}: LifecycleDashboardProps) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [loading, startTransition] = useTransition();
  const [query, setQuery] = useState(params.get('q') ?? '');
  const at = new Date(now);
  const unmanaged = params.get('unmanaged') === '1';
  // The box answers at once; the list follows when the navigation lands.
  const [showUnmanaged, setShowUnmanaged] = useState(unmanaged);
  const filtered = ['q', 'status', 'projectId', 'environmentId', 'provider'].some((key) =>
    Boolean(params.get(key)),
  );

  function update(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === '') next.delete(key);
      else next.set(key, value);
    }
    if (!('page' in changes)) next.delete('page');
    startTransition(() => {
      router.replace(`${pathname}${next.size ? `?${next.toString()}` : ''}`, { scroll: false });
    });
  }

  useEffect(() => {
    if ((params.get('q') ?? '') === query) return;
    const timer = setTimeout(() => {
      update({ q: query.trim() || null });
    }, 300);
    return () => {
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the query drives this effect
  }, [query]);

  const columns: DataTableColumn<LifecycleEntry>[] = [
    {
      id: 'key',
      header: 'Key',
      isRowHeader: true,
      className: 'min-w-48',
      cell: (entry) => (
        <Link
          href={credentialHref(
            workspaceId,
            entry.project.id,
            entry.environment.id,
            entry.secret.id,
          )}
          className="focus-ring rounded-sm font-mono text-sm font-medium break-all hover:underline"
        >
          {entry.secret.key}
        </Link>
      ),
    },
    {
      id: 'project',
      header: 'Project',
      hideBelow: 'md',
      cell: (entry) => <span className="text-sm">{entry.project.name}</span>,
    },
    {
      id: 'environment',
      header: 'Environment',
      cell: (entry) => (
        <span className="flex items-center gap-1 text-sm">
          {entry.environment.name}
          {entry.environment.isProtected ? <ProtectedMark /> : null}
        </span>
      ),
    },
    {
      id: 'status',
      header: 'Status',
      cell: (entry) => (
        <span className="flex flex-wrap items-center gap-1">
          {entry.policy ? (
            <StatusBadge
              tone={LIFECYCLE_STATUS[entry.status].tone}
              label={LIFECYCLE_STATUS[entry.status].label}
            />
          ) : (
            <StatusBadge tone="neutral" label="No policy" dot={false} />
          )}
          {entry.rotationDue ? (
            <StatusBadge tone="warning" label="Rotation due" dot={false} />
          ) : null}
        </span>
      ),
    },
    {
      id: 'owner',
      header: 'Owner',
      hideBelow: 'lg',
      cell: (entry) => (
        <span className="text-sm">
          {entry.policy?.owner
            ? personName(entry.policy.owner)
            : (entry.policy?.ownerTeam ?? <span className="text-muted-foreground">Not set</span>)}
        </span>
      ),
    },
    {
      id: 'expiry',
      header: 'Expiry',
      cell: (entry) =>
        entry.policy?.expiresAt ? (
          <span className="flex flex-col text-sm whitespace-nowrap">
            {day(entry.policy.expiresAt)}
            <span className="text-muted-foreground">
              {formatDaysLeft(entry.policy.expiresAt, at)}
            </span>
          </span>
        ) : (
          <span className="text-sm text-muted-foreground">Unknown</span>
        ),
    },
    {
      id: 'nextRotation',
      header: 'Next rotation',
      hideBelow: 'md',
      cell: (entry) => (
        <span className="text-sm whitespace-nowrap">
          {entry.policy?.paused ? (
            'Paused'
          ) : entry.policy?.nextRotationAt ? (
            day(entry.policy.nextRotationAt)
          ) : (
            <span className="text-muted-foreground">Not scheduled</span>
          )}
        </span>
      ),
    },
    {
      id: 'provider',
      header: 'Provider',
      hideBelow: 'lg',
      cell: (entry) => (
        <span className={cn('text-sm', entry.policy ? '' : 'text-muted-foreground')}>
          {providerLabel(entry.policy, providers)}
        </span>
      ),
    },
    {
      id: 'lastRotated',
      header: 'Last rotated',
      hideBelow: 'lg',
      cell: (entry) => (
        <span className="text-xs whitespace-nowrap text-muted-foreground">
          {entry.policy?.lastRotatedAt ? day(entry.policy.lastRotatedAt) : 'Never'}
        </span>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold tracking-tight">Secret Lifecycle</h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Expiry, rotation and ownership of credentials in the environments you can see. Values are
          never shown here.
        </p>
      </div>
      <SummaryTiles summary={summary} />
      <div aria-busy={loading} className={cn('transition-opacity', loading && 'opacity-60')}>
        <DataTable
          caption="Credentials"
          columns={columns}
          data={list?.items ?? []}
          getRowId={(entry) => entry.secret.id}
          pageSize={false}
          status={list ? 'ready' : 'error'}
          emptyState={
            filtered ? (
              <EmptyState
                icon={SearchX}
                title="No matching credentials"
                description="Try another search or clear the filters."
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setQuery('');
                      update({
                        q: null,
                        status: null,
                        projectId: null,
                        environmentId: null,
                        provider: null,
                      });
                    }}
                  >
                    Clear filters
                  </Button>
                }
              />
            ) : (
              <EmptyState
                icon={KeyRound}
                title={unmanaged ? 'No credentials' : 'No credentials have a lifecycle policy'}
                description={
                  unmanaged
                    ? 'There are no variables in the environments you can see.'
                    : 'Show credentials without a policy to pick one and give it an owner, an expiry date or a rotation plan.'
                }
              />
            )
          }
          errorState={
            <ErrorState
              title="Credentials could not be loaded"
              description="The list is unavailable right now. Nothing has changed."
              onRetry={() => {
                router.refresh();
              }}
            />
          }
          toolbar={
            <>
              <SearchInput
                label="Search by key"
                placeholder="Search keys…"
                value={query}
                onValueChange={setQuery}
                className="sm:max-w-xs"
              />
              <NativeSelect
                aria-label="Status"
                value={params.get('status') ?? ''}
                className="h-control-sm w-auto"
                onChange={(e) => {
                  update({ status: e.target.value || null });
                }}
              >
                <option value="">All statuses</option>
                {LIFECYCLE_STATUSES.map((status) => (
                  <option key={status} value={status}>
                    {LIFECYCLE_STATUS[status].label}
                  </option>
                ))}
              </NativeSelect>
              {projects.length > 0 ? (
                <NativeSelect
                  aria-label="Project"
                  value={params.get('projectId') ?? ''}
                  className="h-control-sm w-auto"
                  onChange={(e) => {
                    update({ projectId: e.target.value || null, environmentId: null });
                  }}
                >
                  <option value="">All projects</option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </NativeSelect>
              ) : null}
              {environments.length > 0 ? (
                <NativeSelect
                  aria-label="Environment"
                  value={params.get('environmentId') ?? ''}
                  className="h-control-sm w-auto"
                  onChange={(e) => {
                    update({ environmentId: e.target.value || null });
                  }}
                >
                  <option value="">All environments</option>
                  {environments.map((environment) => (
                    <option key={environment.id} value={environment.id}>
                      {environment.name}
                    </option>
                  ))}
                </NativeSelect>
              ) : null}
              {providers.length > 0 ? (
                <NativeSelect
                  aria-label="Provider"
                  value={params.get('provider') ?? ''}
                  className="h-control-sm w-auto"
                  onChange={(e) => {
                    update({ provider: e.target.value || null });
                  }}
                >
                  <option value="">All providers</option>
                  {providers
                    .filter((provider) => provider.available !== false)
                    .map((provider) => (
                      <option key={provider.key} value={provider.key}>
                        {provider.name}
                      </option>
                    ))}
                </NativeSelect>
              ) : null}
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="size-4"
                  checked={showUnmanaged}
                  onChange={(e) => {
                    setShowUnmanaged(e.target.checked);
                    update({ unmanaged: e.target.checked ? '1' : null });
                  }}
                />
                Show credentials without a policy
              </label>
            </>
          }
        />
      </div>
      {list && list.total > list.pageSize ? (
        <Pagination
          page={list.page}
          pageCount={Math.ceil(list.total / list.pageSize)}
          totalItems={list.total}
          pageSize={list.pageSize}
          onPageChange={(page) => {
            update({ page: page === 1 ? null : String(page) });
          }}
        />
      ) : null}
    </div>
  );
}
