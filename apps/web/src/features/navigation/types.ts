import type { WorkspaceSearch } from '@envvault/shared';

/** What the sidebar shows below a workspace. Names and looks only. */
export interface NavigationTree {
  projects: { id: string; name: string; color: string }[];
  /** True when the workspace has more projects than the sidebar lists. */
  moreProjects: boolean;
  /** Environments of the project the reader is in; empty outside a project. */
  environments: { id: string; name: string; color: string; isProtected: boolean }[];
}

export type LoadNavigation = (
  workspaceId: string,
  projectId: string | null,
) => Promise<NavigationTree | null>;

export type SearchResult = { ok: true; data: WorkspaceSearch } | { ok: false; message: string };

export type SearchWorkspace = (workspaceId: string, query: string) => Promise<SearchResult>;

/** Projects listed in the sidebar before "All projects" takes over. */
export const SIDEBAR_PROJECTS = 12;
