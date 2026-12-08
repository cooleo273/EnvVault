import type { Metadata } from 'next';
import { z } from 'zod';
import { ApprovalsInbox } from '@/features/collaboration/approvals-inbox';
import { parseView } from '@/features/collaboration/format';
import { withApi } from '@/lib/api/server-api';

export const metadata: Metadata = { title: 'Approvals' };

type SearchParams = Record<string, string | string[] | undefined>;
const one = (value: string | string[] | undefined) =>
  typeof value === 'string' ? value : undefined;

/**
 * Everything in the workspace that waits on, or was asked by, the reader:
 * change requests, access requests and integration approvals. The API returns
 * only what this person may see.
 */
export default async function ApprovalsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const [{ workspaceId }, query] = await Promise.all([params, searchParams]);
  const view = parseView(one(query.view), 'pending_review');
  const page = Math.min(50, Math.max(1, Number.parseInt(one(query.page) ?? '1', 10) || 1));
  const projectId = z.uuid().safeParse(one(query.projectId)).data;
  const q = one(query.q)?.trim().slice(0, 100);

  const [inbox, projects] = await Promise.all([
    withApi((api) =>
      api.approvalInbox(workspaceId, {
        view,
        page,
        pageSize: 20,
        ...(projectId ? { projectId } : {}),
        ...(q ? { q } : {}),
      }),
    ).catch(() => null),
    withApi((api) => api.listProjects(workspaceId, { pageSize: 100 }))
      .then((list) => list.items.map((p) => ({ id: p.id, name: p.name })))
      .catch(() => []),
  ]);

  return (
    <ApprovalsInbox
      caption="Approvals"
      view={view}
      inbox={inbox}
      {...(inbox ? { pendingReview: inbox.pendingReview } : {})}
      filter={{
        param: 'projectId',
        label: 'Project',
        allLabel: 'All projects',
        options: projects,
      }}
    />
  );
}
