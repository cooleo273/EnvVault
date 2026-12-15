import type { Metadata } from 'next';
import { lifecycleQueryFromParams } from '@/features/lifecycle/format';
import { LifecycleDashboard } from '@/features/lifecycle/lifecycle-dashboard';
import { AccessDenied } from '@/features/lifecycle/parts';
import { isApiError, withApi } from '@/lib/api/server-api';

export const metadata: Metadata = { title: 'Secret Lifecycle' };

type SearchParams = Record<string, string | string[] | undefined>;

/**
 * Credentials with a lifecycle policy across the workspace. The API lists
 * only environments the reader can list variables in, and returns metadata:
 * no value is part of any response used here.
 */
export default async function LifecyclePage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const [{ workspaceId }, raw] = await Promise.all([params, searchParams]);
  const query = lifecycleQueryFromParams(raw);

  const [summary, list, projects, providers, environments] = await Promise.all([
    withApi((api) => api.lifecycleSummary(workspaceId)).catch(() => null),
    withApi((api) => api.lifecycle(workspaceId, query)).catch((error: unknown) =>
      isApiError(error, 'FORBIDDEN') ? ('denied' as const) : null,
    ),
    withApi((api) => api.listProjects(workspaceId, { pageSize: 100 }))
      .then((found) => found.items.map((p) => ({ id: p.id, name: p.name })))
      .catch(() => []),
    withApi((api) => api.rotationProviders(workspaceId))
      .then((found) =>
        found.items.map((p) => ({ key: p.key, name: p.name, available: p.available })),
      )
      .catch(() => []),
    query.projectId
      ? withApi((api) =>
          api.listEnvironments(workspaceId, query.projectId ?? '', { pageSize: 200 }),
        )
          .then((found) => found.items.map((e) => ({ id: e.id, name: e.name })))
          .catch(() => [])
      : Promise.resolve([]),
  ]);

  if (list === 'denied')
    return <AccessDenied what="The lifecycle overview is not available to you." />;

  return (
    <LifecycleDashboard
      workspaceId={workspaceId}
      summary={summary}
      list={list}
      projects={projects}
      environments={environments}
      providers={providers.filter((p) => p.key !== 'manual')}
      now={summary?.generatedAt ?? new Date().toISOString()}
    />
  );
}
