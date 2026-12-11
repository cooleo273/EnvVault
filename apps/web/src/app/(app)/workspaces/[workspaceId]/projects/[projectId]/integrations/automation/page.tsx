import type { Metadata } from 'next';
import { ErrorState } from '@/components/feedback/states';
import { AutomationRules } from '@/features/integrations/automation-rules';
import { withApi } from '@/lib/api/server-api';
import { getProject, projectPath } from '@/lib/projects/server';
import { handleApiFailure } from '@/lib/workspaces/server';

export const metadata: Metadata = { title: 'Automation rules' };

export default async function AutomationPage({
  params,
}: {
  params: Promise<{ workspaceId: string; projectId: string }>;
}) {
  const { workspaceId, projectId } = await params;
  const project = await getProject(workspaceId, projectId);
  if (!project.permissions.includes('integration:read')) {
    return (
      <ErrorState
        title="You cannot view automation"
        description="Ask a project admin for access to this project's integrations."
      />
    );
  }
  const { rules, connections } = await withApi(async (api) => {
    const [list, summary] = await Promise.all([
      api.automationRules(workspaceId, projectId),
      api.integrationSummary(workspaceId, projectId),
    ]);
    return { rules: list.items, connections: summary.connections };
  }).catch((error: unknown) =>
    handleApiFailure(error, `${projectPath(workspaceId, projectId)}/integrations/automation`),
  );
  return (
    <AutomationRules
      workspaceId={workspaceId}
      projectId={projectId}
      rules={rules}
      connections={connections}
      canManage={project.permissions.includes('integration:manage') && project.status === 'ACTIVE'}
    />
  );
}
