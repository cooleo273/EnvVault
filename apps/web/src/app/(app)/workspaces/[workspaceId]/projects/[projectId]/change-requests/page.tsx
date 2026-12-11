import type { Metadata } from 'next';
import { z } from 'zod';
import { ApprovalsInbox } from '@/features/collaboration/approvals-inbox';
import { parseView, toInboxItem } from '@/features/collaboration/format';
import { withApi } from '@/lib/api/server-api';

export const metadata: Metadata = { title: 'Change requests' };

type SearchParams = Record<string, string | string[] | undefined>;
const one = (value: string | string[] | undefined) =>
  typeof value === 'string' ? value : undefined;

/** Change requests of one project, in the same views as the workspace inbox. */
export default async function ProjectChangeRequestsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string; projectId: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const [{ workspaceId, projectId }, query] = await Promise.all([params, searchParams]);
  const view = parseView(one(query.view), 'pending_review');
  const page = Math.max(1, Number.parseInt(one(query.page) ?? '1', 10) || 1);
  const environmentId = z.uuid().safeParse(one(query.environmentId)).data;
  const q = one(query.q)?.trim().slice(0, 100);

  const [list, environments] = await Promise.all([
    withApi((api) =>
      api.changeRequests(workspaceId, projectId, {
        view,
        page,
        pageSize: 20,
        ...(environmentId ? { environmentId } : {}),
        ...(q ? { q } : {}),
      }),
    ).catch(() => null),
    withApi((api) => api.listEnvironments(workspaceId, projectId, { pageSize: 200 }))
      .then((found) => found.items.map((e) => ({ id: e.id, name: e.name })))
      .catch(() => []),
  ]);

  return (
    <ApprovalsInbox
      caption="Change requests"
      view={view}
      inbox={list ? { ...list, items: list.items.map(toInboxItem) } : null}
      filter={{
        param: 'environmentId',
        label: 'Environment',
        allLabel: 'All environments',
        options: environments,
      }}
    />
  );
}
