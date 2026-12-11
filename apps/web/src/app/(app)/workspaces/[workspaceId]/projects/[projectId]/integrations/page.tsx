import type { Metadata } from 'next';
import { ErrorState } from '@/components/feedback/states';
import { IntegrationDashboard } from '@/features/integrations/dashboard';
import { withApi } from '@/lib/api/server-api';
import { getProject, projectPath } from '@/lib/projects/server';
import { handleApiFailure } from '@/lib/workspaces/server';

export const metadata: Metadata = { title: 'Integrations' };

export default async function IntegrationsPage({
  params,
}: {
  params: Promise<{ workspaceId: string; projectId: string }>;
}) {
  const { workspaceId, projectId } = await params;
  const project = await getProject(workspaceId, projectId);
  const base = `${projectPath(workspaceId, projectId)}/integrations`;
  if (!project.permissions.includes('integration:read')) {
    return (
      <ErrorState
        title="You cannot view integrations"
        description="Ask a project admin for access to this project's integrations."
      />
    );
  }
  const { summary, recent } = await withApi(async (api) => {
    const [found, jobs] = await Promise.all([
      api.integrationSummary(workspaceId, projectId),
      api.listSyncJobs(workspaceId, projectId, { pageSize: 5 }),
    ]);
    return { summary: found, recent: jobs.items };
  }).catch((error: unknown) => handleApiFailure(error, base));
  return (
    <IntegrationDashboard
      summary={summary}
      recent={recent}
      base={base}
      canSeeBindings={project.permissions.includes('service_identity:read')}
    />
  );
}
