'use client';

import type { EnvironmentSummary } from '@envvault/shared';
import { usePathname } from 'next/navigation';
import { Breadcrumbs } from '@/components/layout/page-header';
import { EnvironmentSelector } from './environment-selector';

const ENVIRONMENT = /\/environments\/([0-9a-f-]{36})(\/[a-z-]+)?(?:\/|$)/i;
/** Views every environment has, so switching keeps the reader on the same one. */
const SHARED_VIEWS = new Set(['/readiness', '/snapshots', '/shares', '/settings']);

/**
 * Workspace, project and, inside an environment, the environment as a
 * switcher. It reads the path because the project layout is not rendered
 * again when the reader moves between environments.
 */
export function ProjectBreadcrumbs({
  workspace,
  project,
  environments,
}: {
  workspace: { id: string; name: string };
  project: { id: string; name: string };
  environments: EnvironmentSummary[];
}) {
  const pathname = usePathname();
  const base = `/workspaces/${workspace.id}`;
  const projectHref = `${base}/projects/${project.id}`;
  const match = ENVIRONMENT.exec(pathname);
  const environmentId = match?.[1]?.toLowerCase();
  const inEnvironment =
    environmentId !== undefined && environments.some((e) => e.id === environmentId);
  const view = match?.[2] ?? '';
  return (
    <Breadcrumbs
      items={[
        { label: workspace.name, href: base },
        { label: 'Projects', href: `${base}/projects` },
        inEnvironment || pathname !== projectHref
          ? { label: project.name, href: projectHref }
          : { label: project.name },
      ]}
      trailing={
        inEnvironment ? (
          <EnvironmentSelector
            environments={environments}
            currentId={environmentId}
            baseHref={`${projectHref}/environments`}
            suffix={SHARED_VIEWS.has(view) ? view : ''}
          />
        ) : undefined
      }
    />
  );
}
