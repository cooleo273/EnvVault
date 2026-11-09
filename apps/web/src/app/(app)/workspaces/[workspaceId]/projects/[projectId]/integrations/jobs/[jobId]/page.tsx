import type { Metadata } from 'next';
import { ErrorState } from '@/components/feedback/states';
import { JobActions } from '@/features/integrations/job-actions';
import { JobDetail } from '@/features/integrations/job-history';
import { withApi } from '@/lib/api/server-api';
import { getProject, projectPath } from '@/lib/projects/server';
import { handleApiFailure } from '@/lib/workspaces/server';

export const metadata: Metadata = { title: 'Synchronisation job' };

export default async function JobPage({
  params,
}: {
  params: Promise<{ workspaceId: string; projectId: string; jobId: string }>;
}) {
  const { workspaceId, projectId, jobId } = await params;
  const project = await getProject(workspaceId, projectId);
  const base = `${projectPath(workspaceId, projectId)}/integrations/jobs`;
  if (!project.permissions.includes('integration:read')) {
    return (
      <ErrorState
        title="You cannot view this job"
        description="Ask a project admin for access to this project's integrations."
      />
    );
  }
  const { job, attempts, environments } = await withApi(async (api) => {
    const [found, history, envs] = await Promise.all([
      api.syncJob(workspaceId, projectId, jobId),
      api.syncJobAttempts(workspaceId, projectId, jobId, { pageSize: 50 }),
      api.listEnvironments(workspaceId, projectId, { pageSize: 200 }),
    ]);
    return { job: found, attempts: history.items, environments: envs.items };
  }).catch((error: unknown) => handleApiFailure(error, `${base}/${jobId}`));
  const canManage =
    project.permissions.includes('integration:manage') && project.status === 'ACTIVE';
  return (
    <JobDetail
      job={job}
      attempts={attempts}
      environment={
        environments.find((e) => e.id === job.environmentId)?.name ?? 'Removed environment'
      }
      actions={
        canManage ? <JobActions workspaceId={workspaceId} projectId={projectId} job={job} /> : null
      }
    />
  );
}
