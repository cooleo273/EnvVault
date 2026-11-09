'use client';

import type { IntegrationApproval } from '@envvault/shared';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { EmptyState } from '@/components/feedback/states';
import { StatusBadge } from '@/components/feedback/status-badge';
import { notify } from '@/components/feedback/toast';
import { Button } from '@/components/ui/button';
import { useStepUp } from '@/features/machines/shared';
import { cancelApprovalAction, decideApprovalAction } from './automation-actions';
import { utc } from './status';

const TONES = {
  PENDING: 'warning',
  APPROVED: 'success',
  DENIED: 'danger',
  CANCELLED: 'neutral',
  EXPIRED: 'neutral',
} as const;

export function Approvals({
  workspaceId,
  projectId,
  approvals,
  canManage,
}: {
  workspaceId: string;
  projectId: string;
  approvals: IntegrationApproval[];
  canManage: boolean;
}) {
  const router = useRouter();
  const { run, dialog } = useStepUp();
  const [pending, setPending] = useState(false);

  async function act(call: () => ReturnType<typeof cancelApprovalAction>) {
    setPending(true);
    try {
      await run(call, (_, message) => {
        if (message) notify.success(message);
        router.refresh();
      });
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-labelledby="approvals-heading" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 id="approvals-heading" className="text-base font-semibold">
          Approvals
        </h2>
        <p className="max-w-2xl text-sm text-muted-foreground">
          An approval covers one integration, target and plan. If a variable changes before the run,
          the run stops and asks again. Whoever requested it cannot approve it. Times are in UTC.
        </p>
      </div>
      {approvals.length === 0 ? (
        <EmptyState title="No approvals" description="Nothing here is waiting for a reviewer." />
      ) : (
        <ul className="flex flex-col gap-3" aria-label="Approvals">
          {approvals.map((a) => (
            <li key={a.id} className="flex flex-col gap-2 rounded-md border p-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <span className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">
                    {a.kind === 'SYNC_RUN' ? 'Run' : 'Automation policy'}: {a.environment.name} to{' '}
                    {a.target ?? 'its target'}
                  </span>
                  <StatusBadge tone={TONES[a.status]} label={a.status.toLowerCase()} />
                </span>
                {a.status === 'PENDING' ? (
                  <span className="flex gap-2">
                    {a.canDecide ? (
                      <>
                        <Button
                          size="sm"
                          disabled={pending}
                          onClick={() => {
                            void act(() =>
                              decideApprovalAction(workspaceId, projectId, a.id, 'approve', {}),
                            );
                          }}
                        >
                          Approve
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={pending}
                          onClick={() => {
                            void act(() =>
                              decideApprovalAction(workspaceId, projectId, a.id, 'deny', {}),
                            );
                          }}
                        >
                          Deny
                        </Button>
                      </>
                    ) : null}
                    {canManage ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={pending}
                        onClick={() => {
                          void act(() => cancelApprovalAction(workspaceId, projectId, a.id));
                        }}
                      >
                        Withdraw
                      </Button>
                    ) : null}
                  </span>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">
                Requested by {a.requestedBy?.email ?? 'a removed user'} on {utc(a.createdAt)} ·{' '}
                {a.approvals} of {a.requiredApprovals} approvals · expires {utc(a.expiresAt)}
              </p>
              {a.summary.keys.length > 0 ? (
                <details className="text-xs">
                  <summary className="cursor-pointer">
                    {a.summary.keys.length}
                    {a.summary.truncated ? ' or more' : ''} variables would change
                  </summary>
                  <ul className="mt-1 flex flex-wrap gap-2 font-mono">
                    {a.summary.keys.map((key) => (
                      <li key={key}>{key}</li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {dialog}
    </section>
  );
}
