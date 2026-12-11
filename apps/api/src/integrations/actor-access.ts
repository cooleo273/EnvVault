import {
  createAuthorizedEnvironmentScope,
  createAuthorizedProjectScope,
  type Repositories,
} from '@envvault/database';
import { evaluateEnvironmentPermissions, evaluateProjectAccess } from '@envvault/shared';
import type { AuthorizedEnvironment, Principal } from '../auth/principal.js';
import type { ProjectCaller } from '../intelligence/environment-access.service.js';

/** Fixed fields the guard would derive from a token; background work has no token. */
function backgroundPrincipal(userId: string): Principal {
  return {
    userId,
    authUserId: '',
    email: '',
    emailVerified: true,
    tokenIssuedAt: new Date(),
  };
}

/**
 * Who a background run acts as, read from the database now and evaluated by
 * the same policy functions as the request guard. Null when the person has no
 * access any more, so a removed member's job or rule stops on its next run.
 */
export async function backgroundCaller(
  repos: Repositories,
  workspaceId: string,
  projectId: string,
  userId: string,
  requestId: string | null,
): Promise<ProjectCaller | null> {
  const membership = await repos.memberships.findActiveMembership(workspaceId, userId);
  if (!membership || membership.workspaceArchived) return null;
  const loaded = await repos.access.loadProject(workspaceId, projectId, membership.membershipId);
  if (loaded?.project.status !== 'ACTIVE') return null;
  const access = evaluateProjectAccess({
    workspacePermissions: membership.permissions,
    projectRolePermissions: loaded.projectRole?.permissions ?? null,
  });
  if (!access.hasAccess) return null;
  if (access.source === 'none') return null;
  return {
    principal: backgroundPrincipal(userId),
    membership,
    project: {
      scope: createAuthorizedProjectScope(workspaceId, projectId),
      permissions: access.permissions,
      access: {
        source: access.source,
        role: loaded.projectRole
          ? { key: loaded.projectRole.key, name: loaded.projectRole.name }
          : null,
      },
      archived: false,
    },
    requestId,
  };
}

export async function backgroundEnvironment(
  repos: Repositories,
  caller: ProjectCaller,
  environmentId: string,
): Promise<AuthorizedEnvironment | null> {
  const { workspaceId, projectId } = caller.project.scope;
  const context = await repos.access.loadEnvironment(
    workspaceId,
    projectId,
    environmentId,
    caller.membership.membershipId,
  );
  if (!context) return null;
  return {
    scope: createAuthorizedEnvironmentScope(workspaceId, projectId, context.environment.id),
    permissions: evaluateEnvironmentPermissions({
      projectPermissions: caller.project.permissions,
      isProtected: context.environment.isProtected,
      grants: context.grants,
    }),
    isProtected: context.environment.isProtected,
    requiredApprovals: context.environment.requiredApprovals,
    archived: context.environment.status === 'ARCHIVED',
  };
}
