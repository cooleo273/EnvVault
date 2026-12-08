import type { ActiveMembership, Repositories } from '@envvault/database';
import {
  APPLY_PERMISSION_OF,
  type ChangeRequestKind,
  evaluateEnvironmentPermissions,
  evaluateProjectAccess,
  REVIEW_PERMISSION_OF,
} from '@envvault/shared';

/** One environment the member can see, with their effective permissions on it. */
export interface VisibleEnvironment {
  environmentId: string;
  projectId: string;
  name: string;
  projectName: string;
  isProtected: boolean;
  requiredApprovals: number;
  permissions: ReadonlySet<string>;
  projectPermissions: ReadonlySet<string>;
}

/**
 * Every environment of the workspace the member can see, evaluated with the
 * policy functions of the request guard from what is stored now. Workspace
 * wide views (the inbox, the temporary access page) filter by this, so they
 * never list anything a project scoped route would hide.
 */
export async function loadVisibleEnvironments(
  repos: Repositories,
  membership: ActiveMembership,
): Promise<Map<string, VisibleEnvironment>> {
  const loaded = await repos.access.loadWorkspace(membership.workspaceId, membership.membershipId);
  const projects = new Map(
    loaded.projects.flatMap((project) => {
      const access = evaluateProjectAccess({
        workspacePermissions: membership.permissions,
        projectRolePermissions: project.rolePermissions,
      });
      return access.hasAccess
        ? [[project.id, { name: project.name, permissions: access.permissions }] as const]
        : [];
    }),
  );
  const visible = new Map<string, VisibleEnvironment>();
  for (const environment of loaded.environments) {
    const project = projects.get(environment.projectId);
    if (!project) continue;
    const permissions = evaluateEnvironmentPermissions({
      projectPermissions: project.permissions,
      isProtected: environment.isProtected,
      grants: environment.grants,
    });
    if (!permissions.has('environment:read')) continue;
    visible.set(environment.id, {
      environmentId: environment.id,
      projectId: environment.projectId,
      name: environment.name,
      projectName: project.name,
      isProtected: environment.isProtected,
      requiredApprovals: environment.requiredApprovals,
      permissions,
      projectPermissions: project.permissions,
    });
  }
  return visible;
}

interface Standing {
  permissions: ReadonlySet<string>;
  isProtected: boolean;
}

/**
 * Whoever may hand out access on an environment. On a protected one that
 * also takes `environment:protect`, exactly as for a direct grant.
 */
export function canGrantAccess(environment: Standing): boolean {
  return (
    environment.permissions.has('access_policy:manage') &&
    (!environment.isProtected || environment.permissions.has('environment:protect'))
  );
}

/**
 * Kinds that are carried out by the system once approved (access is granted
 * in the approving transaction, a rotation is released to its worker). Nobody
 * applies or revises them by hand.
 */
export function isSelfExecutingKind(kind: ChangeRequestKind): boolean {
  return kind === 'ACCESS_GRANT' || kind === 'SECRET_ROTATION';
}

/** Whether these permissions allow deciding a request of this kind. */
export function canReviewKind(kind: ChangeRequestKind, environment: Standing): boolean {
  if (kind === 'ACCESS_GRANT') return canGrantAccess(environment);
  return environment.permissions.has(REVIEW_PERMISSION_OF[kind]);
}

export function canApplyKind(kind: ChangeRequestKind, environment: Standing): boolean {
  if (kind === 'ACCESS_GRANT') return canGrantAccess(environment);
  if (kind === 'SECRET_ROTATION') return false;
  return environment.permissions.has(APPLY_PERMISSION_OF[kind]);
}

/**
 * The environment as the executor of an approved request sees it. The write
 * permissions stand for the approvals behind the request, not for anything
 * the applier holds, and `changeRequestId` lets the write gate tell the two
 * apart. Built only after the approvals were verified.
 */
export function environmentForRequest<T extends Standing>(
  environment: T,
  changeRequestId: string,
): T & { changeRequestId: string } {
  return {
    ...environment,
    permissions: new Set([
      ...environment.permissions,
      'secret:write',
      'secret:delete',
      'secret:rollback',
    ]),
    changeRequestId,
  };
}
