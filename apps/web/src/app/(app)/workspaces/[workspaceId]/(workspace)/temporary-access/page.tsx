import type { Metadata } from 'next';
import { z } from 'zod';
import { TemporaryAccess } from '@/features/collaboration/temporary-access';
import { withApi } from '@/lib/api/server-api';
import { getWorkspace } from '@/lib/workspaces/server';

export const metadata: Metadata = { title: 'Temporary access' };

type SearchParams = Record<string, string | string[] | undefined>;
const one = (value: string | string[] | undefined) =>
  typeof value === 'string' ? value : undefined;
const STATUSES = ['active', 'expired', 'revoked', 'all'] as const;

export default async function TemporaryAccessPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const [{ workspaceId }, query] = await Promise.all([params, searchParams]);
  const workspace = await getWorkspace(workspaceId);
  const status = STATUSES.find((s) => s === one(query.status)) ?? 'active';
  const page = Math.max(1, Number.parseInt(one(query.page) ?? '1', 10) || 1);
  const projectId = z.uuid().safeParse(one(query.projectId)).data;

  const [list, projects] = await Promise.all([
    withApi((api) =>
      api.temporaryAccess(workspaceId, {
        status,
        page,
        pageSize: 20,
        ...(projectId ? { projectId } : {}),
      }),
    ).catch(() => null),
    withApi((api) => api.listProjects(workspaceId, { pageSize: 100 }))
      .then((found) => found.items.map((p) => ({ id: p.id, name: p.name })))
      .catch(() => []),
  ]);

  return (
    <TemporaryAccess
      workspaceId={workspaceId}
      list={list}
      projects={projects}
      archived={workspace.archivedAt !== null}
    />
  );
}
