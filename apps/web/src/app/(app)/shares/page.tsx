import type { Metadata } from 'next';
import { ErrorState } from '@/components/feedback/states';
import { PageHeader } from '@/components/layout/page-header';
import { ReceivedShares } from '@/features/collaboration/received-shares';
import { isApiError, withApi } from '@/lib/api/server-api';
import { handleApiFailure } from '@/lib/workspaces/server';

export const metadata: Metadata = { title: 'Shared with me' };

/** Values teammates shared with the signed in reader by name. Only names and states load here. */
export default async function SharedWithMePage() {
  const received = await withApi((api) => api.receivedShares()).catch((error: unknown) => {
    if (isApiError(error) && error.statusCode < 500) handleApiFailure(error, '/shares');
    return null;
  });
  return (
    <>
      <PageHeader
        title="Shared with me"
        description="Single values that teammates shared with you. A value is fetched only when you press Reveal, and each reveal uses up a retrieval."
        breadcrumbs={[{ label: 'Overview', href: '/dashboard' }, { label: 'Shared with me' }]}
      />
      {received ? (
        <ReceivedShares shares={received.items} />
      ) : (
        <div className="rounded-lg border bg-surface">
          <ErrorState
            title="Shares could not be loaded"
            description="The EnvVault API is unavailable. Try again shortly."
          />
        </div>
      )}
    </>
  );
}
