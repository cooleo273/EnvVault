'use server';

import { SEARCH_LIMITS } from '@envvault/shared';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { AUTH_ROUTES } from '@/config/routes';
import { isApiError, withApi } from '@/lib/api/server-api';
import { type NavigationTree, type SearchResult, SIDEBAR_PROJECTS } from './types';

/*
 * Read only actions behind the sidebar and the command palette. The ids are
 * client controlled; the API decides what this person may see, and both
 * actions return names only.
 */

const id = z.uuid();
const SESSION_ENDED = ['UNAUTHENTICATED', 'TOKEN_EXPIRED', 'TOKEN_REVOKED', 'TOKEN_INVALID'];

/** Null when it cannot be loaded: the sidebar then shows its plain links. */
export async function loadNavigationAction(
  workspaceId: string,
  projectId: string | null,
): Promise<NavigationTree | null> {
  if (!id.safeParse(workspaceId).success) return null;
  const inProject = projectId !== null && id.safeParse(projectId).success ? projectId : null;
  try {
    return await withApi(async (api) => {
      const [projects, environments] = await Promise.all([
        api.listProjects(workspaceId, { pageSize: SIDEBAR_PROJECTS, sort: 'name' }),
        inProject
          ? api
              .listEnvironments(workspaceId, inProject, { pageSize: 100 })
              .then((found) => found.items)
              // A project the reader cannot open still leaves the project list usable.
              .catch(() => [])
          : [],
      ]);
      return {
        projects: projects.items.map((p) => ({ id: p.id, name: p.name, color: p.color })),
        moreProjects: projects.total > projects.items.length,
        environments: environments.map((e) => ({
          id: e.id,
          name: e.name,
          color: e.color,
          isProtected: e.isProtected,
        })),
      };
    });
  } catch {
    return null;
  }
}

export async function searchWorkspaceAction(
  workspaceId: string,
  query: string,
): Promise<SearchResult> {
  const q = query.trim();
  if (!id.safeParse(workspaceId).success || q.length < SEARCH_LIMITS.minQuery) {
    return { ok: true, data: { projects: [], environments: [], secrets: [] } };
  }
  try {
    const data = await withApi((api) =>
      api.searchWorkspace(workspaceId, { q: q.slice(0, SEARCH_LIMITS.maxQuery), limit: 8 }),
    );
    return { ok: true, data };
  } catch (error) {
    if (isApiError(error) && SESSION_ENDED.includes(error.code)) redirect(AUTH_ROUTES.login);
    return {
      ok: false,
      message:
        isApiError(error) && error.code === 'TOO_MANY_REQUESTS'
          ? 'Too many searches. Wait a minute and try again.'
          : 'Search is not available right now.',
    };
  }
}
