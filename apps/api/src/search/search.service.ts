import { Injectable } from '@nestjs/common';
import { createRepositories } from '@envvault/database';
import type { WorkspaceSearch } from '@envvault/shared';
import type { AuthorizedWorkspace, Principal } from '../auth/principal.js';
import { loadVisibleEnvironments } from '../collaboration/access.js';
import { DatabaseService } from '../database/database.service.js';
import { SensitiveRateLimiter } from '../rate-limit/sensitive-rate-limiter.js';

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

/**
 * Finds projects, environments and variables by name for the command
 * palette. It answers from what the caller's own pages already list:
 * environments they can read, and variable names only where they hold
 * `secret:list`, which a protected environment gives through a direct grant
 * and never by inheritance. No value, version or description is read.
 */
@Injectable()
export class SearchService {
  constructor(
    private readonly database: DatabaseService,
    private readonly limiter: SensitiveRateLimiter,
  ) {}

  async search(
    workspace: AuthorizedWorkspace,
    principal: Principal,
    query: { q: string; limit: number },
  ): Promise<WorkspaceSearch> {
    await this.limiter.consume({ userId: principal.userId, action: 'search' });
    const repos = createRepositories(this.database.client);
    const visible = [...(await loadVisibleEnvironments(repos, workspace.membership)).values()];
    const text = query.q.toLowerCase();
    const matches = (name: string) => name.toLowerCase().includes(text);

    const projects = new Map<string, { projectId: string; name: string }>();
    for (const environment of visible) {
      if (matches(environment.projectName)) {
        projects.set(environment.projectId, {
          projectId: environment.projectId,
          name: environment.projectName,
        });
      }
    }
    const listable = new Map(
      visible.filter((e) => e.permissions.has('secret:list')).map((e) => [e.environmentId, e]),
    );
    const found = await repos.secrets.searchNames(
      workspace.scope.workspaceId,
      [...listable.keys()],
      query.q,
      query.limit,
    );
    return {
      projects: [...projects.values()].sort(byName).slice(0, query.limit),
      environments: visible
        .filter((e) => matches(e.name))
        .sort(byName)
        .slice(0, query.limit)
        .map((e) => ({
          environmentId: e.environmentId,
          name: e.name,
          projectId: e.projectId,
          projectName: e.projectName,
          isProtected: e.isProtected,
        })),
      secrets: found.flatMap((secret) => {
        const environment = listable.get(secret.environmentId);
        return environment
          ? [
              {
                secretId: secret.id,
                key: secret.key,
                environmentId: environment.environmentId,
                environmentName: environment.name,
                projectId: environment.projectId,
                projectName: environment.projectName,
                isProtected: environment.isProtected,
              },
            ]
          : [];
      }),
    };
  }
}
