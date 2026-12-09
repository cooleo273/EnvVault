import type { Metadata } from 'next';
import { EncryptionPanel } from '@/features/encryption/encryption-panel';
import { AccessDenied } from '@/features/lifecycle/parts';
import { isApiError, withApi } from '@/lib/api/server-api';
import { getWorkspace } from '@/lib/workspaces/server';

export const metadata: Metadata = { title: 'Encryption' };

const DENIED = 'Encryption settings are shown to people who can read the workspace key.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Which key protects the workspace and the one change that can be in flight.
 * The approvals inbox links here with `?request=<id>` for a key change.
 */
export default async function EncryptionPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<{ request?: string | string[] }>;
}) {
  const [{ workspaceId }, raw] = await Promise.all([params, searchParams]);
  const workspace = await getWorkspace(workspaceId);
  if (!workspace.permissions.includes('workspace_key:read')) return <AccessDenied what={DENIED} />;

  const [encryption, providers] = await Promise.all([
    withApi((api) => api.workspaceEncryption(workspaceId)).catch((error: unknown) =>
      isApiError(error, 'FORBIDDEN') ? ('denied' as const) : null,
    ),
    withApi((api) => api.workspaceKeyProviders(workspaceId))
      .then((found) => found.items)
      .catch(() => []),
  ]);
  if (encryption === 'denied') return <AccessDenied what={DENIED} />;

  const asked = typeof raw.request === 'string' && UUID.test(raw.request) ? raw.request : null;
  const requestId = asked ?? encryption?.openChangeRequestId ?? null;
  const request = requestId
    ? await withApi((api) => api.workspaceChangeRequest(workspaceId, requestId)).catch(() => null)
    : null;

  return (
    <EncryptionPanel
      workspaceId={workspaceId}
      encryption={encryption}
      providers={providers}
      request={request}
      archived={Boolean(workspace.archivedAt)}
    />
  );
}
