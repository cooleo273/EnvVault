import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { z } from 'zod';
import { CredentialLifecycle } from '@/features/lifecycle/credential-lifecycle';
import { credentialHref } from '@/features/lifecycle/format';
import { AccessDenied } from '@/features/lifecycle/parts';
import { isApiError, withApi } from '@/lib/api/server-api';
import { handleApiFailure } from '@/lib/workspaces/server';

export const metadata: Metadata = { title: 'Credential lifecycle' };

type SearchParams = Record<string, string | string[] | undefined>;

/**
 * Lifecycle of one credential. Loads the policy, the status and the rotation
 * history; providers and people are fetched only for readers who may edit the
 * policy. No call made here returns a value.
 */
export default async function CredentialLifecyclePage({
  params,
  searchParams,
}: {
  params: Promise<{
    workspaceId: string;
    projectId: string;
    environmentId: string;
    secretId: string;
  }>;
  searchParams: Promise<SearchParams>;
}) {
  const [{ workspaceId, projectId, environmentId, secretId }, query] = await Promise.all([
    params,
    searchParams,
  ]);
  if (!z.uuid().safeParse(secretId).success) notFound();
  const page = Math.max(
    1,
    Number.parseInt(typeof query.page === 'string' ? query.page : '1', 10) || 1,
  );

  const entry = await withApi((api) =>
    api.secretLifecycle(workspaceId, projectId, environmentId, secretId),
  ).catch((error: unknown) => {
    if (isApiError(error, 'FORBIDDEN')) return null;
    return handleApiFailure(error, credentialHref(workspaceId, projectId, environmentId, secretId));
  });
  if (!entry)
    return <AccessDenied what="The lifecycle of this credential is not available to you." />;

  const [rotations, providers, people] = await Promise.all([
    withApi((api) =>
      api.secretRotations(workspaceId, projectId, environmentId, secretId, { page, pageSize: 20 }),
    ).catch(() => null),
    withApi((api) => api.rotationProviders(workspaceId))
      .then((found) => found.items.filter((p) => p.key !== 'manual'))
      .catch(() => []),
    entry.can.manage
      ? withApi((api) => api.listMembers(workspaceId))
          .then((members) => members.map((m) => m.user))
          .catch(() => [])
      : Promise.resolve([]),
  ]);

  return (
    <CredentialLifecycle
      workspaceId={workspaceId}
      entry={entry}
      rotations={rotations}
      providers={providers}
      people={people}
      now={new Date().toISOString()}
    />
  );
}
