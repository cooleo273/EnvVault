'use client';

import type { SecretShare, SecretShareDetail, SecretShareList } from '@envvault/shared';
import { Share2 } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';
import { type DataTableColumn, DataTable } from '@/components/data/data-table';
import { Pagination } from '@/components/data/pagination';
import { ConfirmDialog } from '@/components/feedback/confirm-dialog';
import { ResponsiveModal } from '@/components/feedback/responsive-modal';
import { EmptyState, ErrorState, LoadingSkeleton } from '@/components/feedback/states';
import { StatusBadge } from '@/components/feedback/status-badge';
import { notify } from '@/components/feedback/toast';
import { Button } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { revokeShareAction, shareDetailAction } from './actions';
import { personName, SHARE_STATUS, when } from './format';

function audience(share: SecretShare): string {
  if (share.mode === 'RECIPIENT') return personName(share.recipient);
  return share.requireAuthentication ? 'Link, sign in required' : 'Link, no sign in';
}

function ShareDetails({
  workspaceId,
  projectId,
  environmentId,
  share,
  onOpenChange,
}: {
  workspaceId: string;
  projectId: string;
  environmentId: string;
  share: SecretShare;
  onOpenChange: (open: boolean) => void;
}) {
  const [detail, setDetail] = useState<SecretShareDetail | null | 'error'>(null);

  useEffect(() => {
    let cancelled = false;
    void shareDetailAction(workspaceId, projectId, environmentId, share.id).then((result) => {
      if (!cancelled) setDetail(result.ok ? result.data : 'error');
    });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, projectId, environmentId, share.id]);

  const status = SHARE_STATUS[share.status];
  return (
    <ResponsiveModal
      open
      onOpenChange={onOpenChange}
      variant="drawer"
      title={`Share of ${share.secret.key}`}
      description="Who it is for and every attempt to open it. The value itself is never shown here."
    >
      <div className="flex flex-col gap-5">
        <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-2 text-sm">
          <dt className="text-muted-foreground">Status</dt>
          <dd>
            <StatusBadge tone={status.tone} label={status.label} />
          </dd>
          <dt className="text-muted-foreground">Shared with</dt>
          <dd>{audience(share)}</dd>
          <dt className="text-muted-foreground">Version</dt>
          <dd>Version {share.version}</dd>
          <dt className="text-muted-foreground">Retrievals</dt>
          <dd>
            {share.retrievalCount} of {share.maxRetrievals}
          </dd>
          <dt className="text-muted-foreground">Created</dt>
          <dd>
            {when(share.createdAt)} by {personName(share.createdBy)}
          </dd>
          <dt className="text-muted-foreground">Expires</dt>
          <dd>{when(share.expiresAt)}</dd>
          {share.revokedAt ? (
            <>
              <dt className="text-muted-foreground">Revoked</dt>
              <dd>{when(share.revokedAt)}</dd>
            </>
          ) : null}
          {share.note ? (
            <>
              <dt className="text-muted-foreground">Note</dt>
              <dd className="whitespace-pre-wrap">{share.note}</dd>
            </>
          ) : null}
        </dl>
        <section aria-labelledby="share-history-heading" className="flex flex-col gap-2">
          <h3 id="share-history-heading" className="text-sm font-semibold">
            Retrieval history
          </h3>
          {detail === null ? (
            <LoadingSkeleton variant="list" rows={2} label="Loading retrieval history…" />
          ) : detail === 'error' ? (
            <ErrorState
              title="History could not be loaded"
              description="Close this panel and open it again."
              className="py-6"
            />
          ) : detail.accesses.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Nobody has tried to open this share yet.
            </p>
          ) : (
            <ul className="divide-y rounded-md border" aria-label="Retrieval history">
              {detail.accesses.map((access) => (
                <li key={access.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
                  <StatusBadge
                    tone={access.outcome === 'RETRIEVED' ? 'success' : 'danger'}
                    label={access.outcome === 'RETRIEVED' ? 'Retrieved' : 'Refused'}
                  />
                  <span>{access.user ? personName(access.user) : 'Someone not signed in'}</span>
                  {access.reason ? (
                    <span className="text-xs text-muted-foreground">
                      {access.reason.toLowerCase().replaceAll('_', ' ')}
                    </span>
                  ) : null}
                  <span className="ml-auto text-xs text-muted-foreground">
                    {when(access.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </ResponsiveModal>
  );
}

/** Shares of one environment: who can open what, how often it was opened, and revocation. */
export function SharesList({
  workspaceId,
  projectId,
  environmentId,
  list,
}: {
  workspaceId: string;
  projectId: string;
  environmentId: string;
  /** Null when loading the list failed. */
  list: SecretShareList | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [loading, startTransition] = useTransition();
  const [detailOf, setDetailOf] = useState<SecretShare | null>(null);
  const status = params.get('status') ?? 'all';

  function update(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    if (!('page' in changes)) next.delete('page');
    startTransition(() => {
      router.replace(`${pathname}${next.size ? `?${next.toString()}` : ''}`, { scroll: false });
    });
  }

  const columns: DataTableColumn<SecretShare>[] = [
    {
      id: 'variable',
      header: 'Variable',
      isRowHeader: true,
      cell: (share) => (
        <span className="font-mono text-xs font-medium">
          {share.secret.key}
          <span className="ml-1.5 font-normal text-muted-foreground">v{share.version}</span>
        </span>
      ),
    },
    {
      id: 'status',
      header: 'Status',
      cell: (share) => (
        <StatusBadge
          tone={SHARE_STATUS[share.status].tone}
          label={SHARE_STATUS[share.status].label}
        />
      ),
    },
    { id: 'audience', header: 'Shared with', cell: (share) => audience(share) },
    {
      id: 'retrievals',
      header: 'Retrievals',
      cell: (share) => `${String(share.retrievalCount)} of ${String(share.maxRetrievals)}`,
    },
    {
      id: 'expires',
      header: 'Expires',
      hideBelow: 'md',
      cell: (share) => <span className="text-xs whitespace-nowrap">{when(share.expiresAt)}</span>,
    },
    {
      id: 'createdBy',
      header: 'Shared by',
      hideBelow: 'lg',
      cell: (share) => personName(share.createdBy),
    },
    {
      id: 'actions',
      header: 'Actions',
      align: 'end',
      cell: (share) => (
        <span className="flex justify-end gap-1">
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Details of the share of ${share.secret.key}`}
            onClick={() => {
              setDetailOf(share);
            }}
          >
            Details
          </Button>
          {share.viewer.canRevoke && share.status === 'ACTIVE' ? (
            <ConfirmDialog
              title={`Revoke the share of ${share.secret.key}?`}
              description={`${audience(share)} can no longer open it. Values already retrieved cannot be taken back.`}
              confirmLabel="Revoke"
              destructive
              onConfirm={async () => {
                const result = await revokeShareAction(
                  workspaceId,
                  projectId,
                  environmentId,
                  share.id,
                );
                if (!result.ok) {
                  notify.error(result.message);
                  throw new Error(result.message);
                }
                notify.success(result.message ?? 'Share revoked.');
                router.refresh();
              }}
              trigger={
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Revoke the share of ${share.secret.key}`}
                >
                  Revoke
                </Button>
              }
            />
          ) : null}
        </span>
      ),
    },
  ];

  return (
    <section aria-labelledby="shares-heading" className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h3 id="shares-heading" className="text-sm font-semibold">
          Shares
        </h3>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Single values shared from this environment with a named person or an expiring link. Share
          a value from its row on the Overview tab. Values are never shown here.
        </p>
      </div>
      <div aria-busy={loading} className={cn('transition-opacity', loading && 'opacity-60')}>
        <DataTable
          caption="Secret shares"
          columns={columns}
          data={list?.items ?? []}
          getRowId={(share) => share.id}
          pageSize={false}
          status={list ? 'ready' : 'error'}
          emptyState={
            <EmptyState
              icon={Share2}
              title={status === 'all' ? 'Nothing has been shared' : 'No matching shares'}
              description="Shares appear here with their status and retrieval history."
            />
          }
          errorState={
            <ErrorState
              title="Shares could not be loaded"
              onRetry={() => {
                router.refresh();
              }}
            />
          }
          toolbar={
            <NativeSelect
              aria-label="Status"
              value={status}
              className="h-control-sm w-auto"
              onChange={(e) => {
                update({ status: e.target.value === 'all' ? null : e.target.value });
              }}
            >
              <option value="all">All shares</option>
              <option value="active">Active</option>
              <option value="inactive">Expired, revoked or used up</option>
            </NativeSelect>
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
      {detailOf ? (
        <ShareDetails
          key={detailOf.id}
          workspaceId={workspaceId}
          projectId={projectId}
          environmentId={environmentId}
          share={detailOf}
          onOpenChange={(open) => {
            if (!open) setDetailOf(null);
          }}
        />
      ) : null}
    </section>
  );
}
