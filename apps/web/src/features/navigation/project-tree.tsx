'use client';

import { ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { colorOf } from '@/features/projects/visual';
import { cn } from '@/lib/utils';
import type { LoadNavigation, NavigationTree } from './types';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const PROJECT = new RegExp(`/projects/(${UUID})(?:/|$)`, 'i');
const ENVIRONMENT = new RegExp(`/environments/(${UUID})(?:/|$)`, 'i');

const linkClass = (current: boolean) =>
  cn(
    'focus-ring flex h-control-sm items-center gap-2 rounded-md px-2 text-sm transition-colors',
    current
      ? 'bg-accent font-medium text-foreground'
      : 'text-muted-foreground hover:bg-accent hover:text-foreground',
  );

/**
 * The reader's position below "Projects": the workspace's projects and, for
 * the project they are in, its environments. Without it (still loading, or
 * the API did not answer) the sidebar is its plain list of links.
 */
export function ProjectTree({
  workspace,
  pathname,
  load,
  onNavigate,
}: {
  workspace: { id: string; name: string };
  pathname: string;
  load: LoadNavigation;
  onNavigate?: (() => void) | undefined;
}) {
  const projectId = PROJECT.exec(pathname)?.[1]?.toLowerCase() ?? null;
  const environmentId = ENVIRONMENT.exec(pathname)?.[1]?.toLowerCase() ?? null;
  const [loaded, setLoaded] = useState<{
    workspaceId: string;
    projectId: string | null;
    tree: NavigationTree;
  } | null>(null);

  const here = loaded?.workspaceId === workspace.id ? loaded : null;
  const environments = here?.projectId === projectId ? here.tree.environments : [];
  // An environment created after the list was read: read it once more, and only once.
  const unknown =
    environmentId !== null && here?.projectId === projectId
      ? environments.some((e) => e.id === environmentId)
        ? ''
        : environmentId
      : '';

  useEffect(() => {
    let cancelled = false;
    void load(workspace.id, projectId).then((tree) => {
      if (!cancelled && tree) setLoaded({ workspaceId: workspace.id, projectId, tree });
    });
    return () => {
      cancelled = true;
    };
  }, [load, workspace.id, projectId, unknown]);

  if (!here || here.tree.projects.length === 0) return null;
  const base = `/workspaces/${workspace.id}/projects`;
  const follow = onNavigate ? { onClick: onNavigate } : {};
  return (
    <ul
      aria-label={`Projects in ${workspace.name}`}
      data-project-tree=""
      className="ml-4 flex flex-col gap-0.5 border-l pl-2"
    >
      {here.tree.projects.map((project) => {
        const inProject = project.id === projectId;
        return (
          <li key={project.id}>
            <Link
              href={`${base}/${project.id}`}
              aria-current={inProject && environmentId === null ? 'location' : undefined}
              className={linkClass(inProject && environmentId === null)}
              {...follow}
            >
              <span
                aria-hidden="true"
                className={cn('size-2 shrink-0 rounded-full', colorOf(project.color).dot)}
              />
              <span className="truncate">{project.name}</span>
            </Link>
            {inProject && environments.length > 0 ? (
              <ul
                aria-label={`Environments of ${project.name}`}
                className="mt-0.5 ml-3 flex flex-col gap-0.5 border-l pl-2"
              >
                {environments.map((environment) => {
                  const current = environment.id === environmentId;
                  return (
                    <li key={environment.id}>
                      <Link
                        href={`${base}/${project.id}/environments/${environment.id}`}
                        aria-current={current ? 'location' : undefined}
                        className={linkClass(current)}
                        {...follow}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            'size-1.5 shrink-0 rounded-full',
                            colorOf(environment.color).dot,
                          )}
                        />
                        <span className="truncate">{environment.name}</span>
                        {environment.isProtected ? (
                          <>
                            <ShieldCheck
                              aria-hidden="true"
                              className="ml-auto size-3.5 shrink-0 text-protected"
                            />
                            <span className="sr-only">(protected)</span>
                          </>
                        ) : null}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </li>
        );
      })}
      {here.tree.moreProjects ? (
        <li>
          <Link href={base} className={linkClass(false)} {...follow}>
            All projects
          </Link>
        </li>
      ) : null}
    </ul>
  );
}
