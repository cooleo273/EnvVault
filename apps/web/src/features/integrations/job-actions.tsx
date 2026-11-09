'use client';

import type { SyncJob } from '@envvault/shared';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { notify } from '@/components/feedback/toast';
import { Button } from '@/components/ui/button';
import { useStepUp } from '@/features/machines/shared';
import { cancelJobAction, retryJobAction } from './automation-actions';

const CANCELLABLE: SyncJob['status'][] = [
  'AWAITING_APPROVAL',
  'QUEUED',
  'RUNNING',
  'RETRY_SCHEDULED',
];
const RETRYABLE: SyncJob['status'][] = ['FAILED', 'PARTIAL', 'CANCELLED', 'DEAD_LETTERED'];

export function JobActions({
  workspaceId,
  projectId,
  job,
}: {
  workspaceId: string;
  projectId: string;
  job: SyncJob;
}) {
  const router = useRouter();
  const { run, dialog } = useStepUp();
  const [pending, setPending] = useState(false);

  async function act(action: 'cancel' | 'retry') {
    setPending(true);
    try {
      await run(
        () =>
          action === 'cancel'
            ? cancelJobAction(workspaceId, projectId, job.id)
            : retryJobAction(workspaceId, projectId, job.id),
        (data, message) => {
          if (message) notify.success(message);
          router.push(`./${data.id}`);
          router.refresh();
        },
        () => void act(action),
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex gap-2">
      {CANCELLABLE.includes(job.status) && !job.cancelRequested ? (
        <Button
          variant="outline"
          size="sm"
          disabled={pending}
          onClick={() => {
            void act('cancel');
          }}
        >
          Cancel job
        </Button>
      ) : null}
      {RETRYABLE.includes(job.status) && job.mappingId ? (
        <Button
          variant="outline"
          size="sm"
          disabled={pending}
          onClick={() => {
            void act('retry');
          }}
        >
          Retry
        </Button>
      ) : null}
      {dialog}
    </div>
  );
}
