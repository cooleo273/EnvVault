'use client';

import type { ApprovalInboxItem, ChangeRequestView } from '@envvault/shared';
import { ClipboardCheck, LockIcon, SearchX } from 'lucide-react';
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
import { cn } from '@/lib/utils';
import { INBOX_TABS, operationLabel, personName, requestStatus, when } from './format';

export interface InboxPage {
  items: ApprovalInboxItem[];
  page: number;
  pageSize: number;
  total: number;
}

export interface InboxFilter {
  /** Query parameter the choice is written to. */
  param: 'projectId' | 'environmentId';
  label: string;
  allLabel: string;
  options: readonly { id: string; name: string }[];
}

const columns: DataTableColumn<ApprovalInboxItem>[] = [
  {
    id: 'title',
    header: 'Request',
    isRowHeader: true,
    className: 'min-w-56',
    cell: (item) => (
      <div className="flex min-w-0 flex-col gap-0.5">
        <Link
          href={item.link}
          className="focus-ring truncate rounded-sm text-sm font-medium hover:underline"
        >
          {item.title}
        </Link>
        <span className="text-xs text-muted-foreground">
          {operationLabel(item.operation)}
          {item.viewer.isRequester ? ' · requested by you' : ''}
        </span>
      </div>
    ),
  },
  {
    id: 'where',
    header: 'Environment',
    cell: (item) =>
      // A request about the workspace itself belongs to no environment.
      item.source === 'workspace_request' ? (
        <span className="text-xs text-muted-foreground">Whole workspace</span>
      ) : (
        <span className="flex flex-col text-xs">
          <span className="flex items-center gap-1">
            {item.environment.name}
            {item.environment.isProtected ? (
              <>
                <LockIcon aria-hidden="true" className="size-3 text-warning" />
                <span className="sr-only">, protected</span>
              </>
            ) : null}
          </span>
          <span className="text-muted-foreground">{item.project.name}</span>
        </span>
      ),
  },
  {
    id: 'requester',
    header: 'Requested by',
    hideBelow: 'md',
    cell: (item) => <span className="text-xs">{personName(item.requestedBy)}</span>,
  },
  {
    id: 'approvals',
    header: 'Approvals',
    cell: (item) => (
      <span className="text-xs whitespace-nowrap tabular-nums">
        {item.approvals} of {item.requiredApprovals}
      </span>
    ),
  },
  {
    id: 'status',
    header: 'Status',
    cell: (item) => (
      <StatusBadge
        tone={requestStatus(item.operation, item.status).tone}
        label={requestStatus(item.operation, item.status).label}
      />
    ),
  },
  {
    id: 'expires',
    header: 'Expires',
    hideBelow: 'lg',
    cell: (item) => (
      <span className="text-xs whitespace-nowrap text-muted-foreground">
        {item.expiresAt ? when(item.expiresAt) : 'No expiry'}
      </span>
    ),
  },
];

/**
 * Requests in one view of the inbox. The view, search, filter and page live
 * in the URL and the server fetches one page; rows carry names, counts and
 * states only.
 */
export function ApprovalsInbox({
  caption,
  view,
  inbox,
  pendingReview,
  filter,
}: {
  caption: string;
  view: ChangeRequestView;
  /** Null when loading the list failed. */
  inbox: InboxPage | null;
  /** How many requests wait for the reader, when the list reports it. */
  pendingReview?: number;
  filter?: InboxFilter;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [loading, startTransition] = useTransition();
  const [query, setQuery] = useState(params.get('q') ?? '');
  const filterValue = filter ? (params.get(filter.param) ?? '') : '';
  const filtered = Boolean(params.get('q')) || filterValue !== '';

  function hrefWith(changes: Record<string, string | null>): string {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === '') next.delete(key);
      else next.set(key, value);
    }
    if (!('page' in changes)) next.delete('page');
    return `${pathname}${next.size ? `?${next.toString()}` : ''}`;
  }

  function update(changes: Record<string, string | null>) {
    startTransition(() => {
      router.replace(hrefWith(changes), { scroll: false });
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

  const tab = INBOX_TABS.find((t) => t.view === view);

  return (
    <section aria-label={caption} className="flex flex-col gap-3">
      <nav aria-label="Request views" className="-mb-px flex gap-1 overflow-x-auto border-b">
        {INBOX_TABS.map((t) => {
          const active = t.view === view;
          const count = t.view === 'pending_review' ? pendingReview : undefined;
          return (
            <Link
              key={t.view}
              href={hrefWith({ view: t.view })}
              aria-current={active ? 'page' : undefined}
              scroll={false}
              className={cn(
                'focus-ring flex shrink-0 items-center gap-1.5 rounded-t-md border-b-2 px-3 py-2 text-sm transition-colors',
                active
                  ? 'border-brand font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {t.label}
              {count ? (
                <span
                  className="rounded-sm bg-secondary px-1 text-2xs font-medium text-secondary-foreground tabular-nums"
                  data-testid="pending-review-count"
                >
                  {count}
                  <span className="sr-only"> waiting</span>
                </span>
              ) : null}
            </Link>
          );
        })}
      </nav>
      <div aria-busy={loading} className={cn('transition-opacity', loading && 'opacity-60')}>
        <DataTable
          caption={caption}
          columns={columns}
          data={inbox?.items ?? []}
          getRowId={(item) => `${item.source}:${item.id}`}
          pageSize={false}
          status={inbox ? 'ready' : 'error'}
          emptyState={
            filtered ? (
              <EmptyState
                icon={SearchX}
                title="No matching requests"
                description="Try another search or clear the filters."
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setQuery('');
                      update({ q: null, ...(filter ? { [filter.param]: null } : {}) });
                    }}
                  >
                    Clear filters
                  </Button>
                }
              />
            ) : (
              <EmptyState
                icon={ClipboardCheck}
                title={tab?.empty ?? 'No requests'}
                description="Change requests, access requests and integration approvals show up here."
              />
            )
          }
          errorState={
            <ErrorState
              title="Requests could not be loaded"
              description="The list is unavailable right now. Nothing has changed."
              onRetry={() => {
                router.refresh();
              }}
            />
          }
          toolbar={
            <>
              <SearchInput
                label="Search requests"
                placeholder="Search titles…"
                value={query}
                onValueChange={setQuery}
                className="sm:max-w-xs"
              />
              {filter && filter.options.length > 0 ? (
                <NativeSelect
                  aria-label={filter.label}
                  value={filterValue}
                  className="h-control-sm w-auto"
                  onChange={(e) => {
                    update({ [filter.param]: e.target.value || null });
                  }}
                >
                  <option value="">{filter.allLabel}</option>
                  {filter.options.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.name}
                    </option>
                  ))}
                </NativeSelect>
              ) : null}
            </>
          }
        />
      </div>
      {inbox && inbox.total > inbox.pageSize ? (
        <Pagination
          page={inbox.page}
          pageCount={Math.ceil(inbox.total / inbox.pageSize)}
          totalItems={inbox.total}
          pageSize={inbox.pageSize}
          onPageChange={(page) => {
            update({ page: page === 1 ? null : String(page) });
          }}
        />
      ) : null}
    </section>
  );
}
