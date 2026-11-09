import type { Metadata } from 'next';
import { syncJobStatusSchema } from '@envvault/shared';
import { ErrorState } from '@/components/feedback/states';
import { JobHistory } from '@/features/integrations/job-history';
import { withApi } from '@/lib/api/server-api';
import { getProject, projectPath } from '@/lib/projects/server';
import { handleApiFailure } from '@/lib/workspaces/server';

export const metadata: Metadata = { title: 'Synchronisation history' };

const text = (value: string | string[] | undefined) =>
  typeof value === 'string' && value !== '' ? value : undefined;
/** A date from the filter form, as the start or end of that UTC day. */
const day = (value: string | undefined, end: boolean) =>
  value && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? `${value}T${end ? '23:59:59.999' : '00:00:00.000'}Z`
    : undefined;

export default async function JobsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string; projectId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId, projectId } = await params;
  const query = await searchParams;
  const project = await getProject(workspaceId, projectId);
  const base = `${projectPath(workspaceId, projectId)}/integrations/jobs`;
  if (!project.permissions.includes('integration:read')) {
    return (
      <ErrorState
        title="You cannot view this history"
        description="Ask a project admin for access to this project's integrations."
      />
    );
  }
  const status = syncJobStatusSchema.safeParse(query.status);
  const provider = text(query.provider) === 'vercel' ? ('vercel' as const) : undefined;
  const environmentId = text(query.environmentId);
  const from = text(query.from);
  const to = text(query.to);
  const search = text(query.search)?.slice(0, 100);
  const page = Math.max(1, Number(text(query.page)) || 1);
  const { jobs, environments } = await withApi(async (api) => {
    const [list, envs] = await Promise.all([
      api.listSyncJobs(workspaceId, projectId, {
        page,
        pageSize: 25,
        ...(status.success ? { status: status.data } : {}),
        ...(provider ? { provider } : {}),
        ...(environmentId ? { environmentId } : {}),
        ...(day(from, false) ? { from: day(from, false) } : {}),
        ...(day(to, true) ? { to: day(to, true) } : {}),
        ...(search ? { search } : {}),
      }),
      api.listEnvironments(workspaceId, projectId, { pageSize: 200 }),
    ]);
    return { jobs: list, environments: envs.items };
  }).catch((error: unknown) => handleApiFailure(error, base));
  return (
    <JobHistory
      jobs={jobs}
      environments={environments}
      base={base}
      filters={{
        status: status.success ? status.data : undefined,
        provider,
        environmentId,
        from,
        to,
        search,
      }}
    />
  );
}
