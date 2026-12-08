import type { Metadata } from 'next';
import { SharesList } from '@/features/collaboration/shares-list';
import { withApi } from '@/lib/api/server-api';

export const metadata: Metadata = { title: 'Shares' };

type SearchParams = Record<string, string | string[] | undefined>;
const one = (value: string | string[] | undefined) =>
  typeof value === 'string' ? value : undefined;
const STATUSES = ['active', 'inactive', 'all'] as const;

export default async function EnvironmentSharesPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string; projectId: string; environmentId: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const [{ workspaceId, projectId, environmentId }, query] = await Promise.all([
    params,
    searchParams,
  ]);
  const status = STATUSES.find((s) => s === one(query.status)) ?? 'all';
  const page = Math.max(1, Number.parseInt(one(query.page) ?? '1', 10) || 1);
  // The environment layout already answers 404 for an environment the reader cannot see.
  const list = await withApi((api) =>
    api.secretShares(workspaceId, projectId, environmentId, { status, page, pageSize: 20 }),
  ).catch(() => null);

  return (
    <SharesList
      workspaceId={workspaceId}
      projectId={projectId}
      environmentId={environmentId}
      list={list}
    />
  );
}
