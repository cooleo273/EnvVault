import type { Metadata } from 'next';
import { Approvals } from '@/features/integrations/approvals';
import { withApi } from '@/lib/api/server-api';
import { getProject, projectPath } from '@/lib/projects/server';
import { handleApiFailure } from '@/lib/workspaces/server';

export const metadata: Metadata = { title: 'Approvals' };

export default async function ApprovalsPage({
  params,
}: {
  params: Promise<{ workspaceId: string; projectId: string }>;
}) {
  const { workspaceId, projectId } = await params;
  const project = await getProject(workspaceId, projectId);
  // No permission gate here: the API returns only what this person may review.
  const list = await withApi((api) => api.integrationApprovals(workspaceId, projectId)).catch(
    (error: unknown) =>
      handleApiFailure(error, `${projectPath(workspaceId, projectId)}/integrations/approvals`),
  );
  return (
    <Approvals
      workspaceId={workspaceId}
      projectId={projectId}
      approvals={list.items}
      canManage={project.permissions.includes('integration:manage') && project.status === 'ACTIVE'}
    />
  );
}
