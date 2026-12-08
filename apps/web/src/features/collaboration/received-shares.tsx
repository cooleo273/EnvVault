'use client';

import type { ReceivedShare } from '@envvault/shared';
import { Inbox } from 'lucide-react';
import { EmptyState } from '@/components/feedback/states';
import { StatusBadge } from '@/components/feedback/status-badge';
import { retrieveReceivedShareAction } from './actions';
import { personName, SHARE_STATUS, when } from './format';
import { SharedValueReveal } from './shared-value';

/** Values shared with the signed in reader by name. Nothing is fetched until Reveal is pressed. */
export function ReceivedShares({ shares }: { shares: ReceivedShare[] }) {
  if (shares.length === 0) {
    return (
      <div className="rounded-lg border bg-surface">
        <EmptyState
          icon={Inbox}
          title="Nothing has been shared with you"
          description="When a teammate shares a value with you by name, it appears here until it expires or is used up."
        />
      </div>
    );
  }
  return (
    <ul className="flex flex-col gap-3" aria-label="Values shared with you">
      {shares.map((share) => {
        const status = SHARE_STATUS[share.status];
        return (
          <li
            key={share.id}
            className="flex flex-col gap-3 rounded-lg border bg-surface p-4"
            data-testid="received-share"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-sm font-medium">{share.secretKey}</span>
              <StatusBadge tone={status.tone} label={status.label} />
            </div>
            <p className="text-xs text-muted-foreground">
              Shared by {personName(share.sharedBy)} in {share.workspace.name} on{' '}
              {when(share.createdAt)}. Expires {when(share.expiresAt)}.
            </p>
            {share.note ? <p className="text-sm whitespace-pre-wrap">{share.note}</p> : null}
            {share.status === 'ACTIVE' ? (
              <SharedValueReveal
                secretKey={share.secretKey}
                remaining={share.remainingRetrievals}
                retrieve={() => retrieveReceivedShareAction(share.id)}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
