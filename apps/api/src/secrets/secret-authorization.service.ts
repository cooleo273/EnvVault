import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { createRepositories, type Repositories } from '@envvault/database';
import { currentEnvironmentPermissions } from '../auth/current-access.js';
import {
  AUTH_ERROR_CODES,
  COLLABORATION_ERROR_CODES,
  directWritesRequireChangeRequest,
  type PermissionKey,
} from '@envvault/shared';
import type { AuthorizedEnvironment, MachinePrincipal, Principal } from '../auth/principal.js';
import { ApiException } from '../common/api-exception.js';
import { DatabaseService } from '../database/database.service.js';

/** Who is acting, where, and under which request id (for audit correlation). */
export interface SecretRequestContext {
  principal: Principal;
  environment: AuthorizedEnvironment;
  requestId: string | null;
}

/** A machine identity acting on an environment its grants allow. */
export interface MachineRequestContext {
  machine: MachinePrincipal;
  environment: AuthorizedEnvironment;
  requestId: string | null;
}

/** Either kind of caller, for decryption and audit (never for permission checks). */
export type VaultContext = SecretRequestContext | MachineRequestContext;

/** Permissions whose use changes what an environment holds. */
const WRITE_PERMISSIONS: ReadonlySet<PermissionKey> = new Set<PermissionKey>([
  'secret:write',
  'secret:delete',
  'secret:rollback',
]);

/**
 * Capability checks for secret routes, on top of the global guard.
 *
 * The guard already loaded the caller's membership, project role and grants
 * for this environment from the database on this request (so revoked access
 * and expired grants are never honoured) and requires `secret:list` to reach
 * any secret route. The data plane permissions below are checked here so a
 * refusal can be audited. Protected environments never inherit them (see
 * evaluateEnvironmentPermissions): there they come only from explicit grants.
 *
 *   metadata read  secret:list     value read  secret:read
 *   create/update  secret:write    delete      secret:delete
 *   restore        secret:delete
 *
 * Every write path of the API asks here, so this is also where a protected
 * environment with a reviewer count refuses direct writes: there a change
 * arrives only as an approved change request, whatever the caller holds.
 */
@Injectable()
export class SecretAuthorizationService {
  private readonly logger = new Logger(SecretAuthorizationService.name);

  constructor(private readonly database: DatabaseService) {}

  async require(
    ctx: SecretRequestContext,
    permission: PermissionKey,
    action: string,
    secretId?: string,
  ): Promise<void> {
    if (
      WRITE_PERMISSIONS.has(permission) &&
      !ctx.environment.changeRequestId &&
      directWritesRequireChangeRequest(ctx.environment)
    ) {
      await this.recordDenial(ctx, action, secretId, { reason: 'change_request_required' });
      throw new ApiException(
        HttpStatus.CONFLICT,
        COLLABORATION_ERROR_CODES.CHANGE_REQUEST_REQUIRED,
        'This environment requires review. Propose the change as a change request.',
      );
    }
    if (ctx.environment.permissions.has(permission)) return;
    await this.recordDenial(ctx, action, secretId, { permission });
    throw new ApiException(
      HttpStatus.FORBIDDEN,
      AUTH_ERROR_CODES.FORBIDDEN,
      ctx.environment.isProtected
        ? `This environment is protected. ${permission} must be granted to you on it directly.`
        : 'You do not have permission to perform this action',
    );
  }

  /**
   * Values of protected environments are revealed only after a recent
   * password confirmation (step up), in addition to the permission.
   */
  async requireStepUpIfProtected(
    ctx: SecretRequestContext,
    secretId: string | null,
    attempted = 'secret.revealed',
  ): Promise<void> {
    if (!ctx.environment.isProtected) return;
    const expiry = await createRepositories(this.database.client).authState.findActiveStepUpExpiry(
      ctx.principal.userId,
    );
    if (expiry) return;
    await this.recordDenial(ctx, attempted, secretId ?? undefined, { reason: 'step_up_required' });
    throw new ApiException(
      HttpStatus.FORBIDDEN,
      AUTH_ERROR_CODES.STEP_UP_REQUIRED,
      'Confirm your password to read values in a protected environment',
    );
  }

  /**
   * Evaluates the caller's access again inside a write transaction (`repos` is
   * bound to it). Refuses when any permission was revoked since the request
   * was authorized, before the transaction writes anything.
   */
  async recheck(
    ctx: SecretRequestContext,
    repos: Repositories,
    permissions: readonly PermissionKey[],
    action: string,
  ): Promise<void> {
    const current = await currentEnvironmentPermissions(
      repos,
      ctx.principal.userId,
      ctx.environment.scope,
    );
    // An applied change request acts on its approvals, not on the applier's
    // own write access; what must still hold is the right to apply.
    const needed: readonly PermissionKey[] = ctx.environment.changeRequestId
      ? ['change_request:apply']
      : permissions;
    const missing = needed.filter((p) => !current.has(p));
    if (missing.length === 0) return;
    await this.recordDenial(ctx, action, undefined, {
      reason: 'access_changed',
      permission: missing.join(','),
    });
    throw new ApiException(
      HttpStatus.FORBIDDEN,
      AUTH_ERROR_CODES.FORBIDDEN,
      'Your access changed while this was being prepared. Nothing was changed.',
    );
  }

  private async recordDenial(
    ctx: SecretRequestContext,
    attempted: string,
    secretId: string | undefined,
    metadata: Record<string, string>,
  ): Promise<void> {
    try {
      await createRepositories(this.database.client).audit.append({
        workspaceId: ctx.environment.scope.workspaceId,
        projectId: ctx.environment.scope.projectId,
        environmentId: ctx.environment.scope.environmentId,
        actorUserId: ctx.principal.userId,
        action: 'secret.access_denied',
        outcome: 'DENIED',
        resourceType: 'secret',
        resourceId: secretId ?? null,
        requestId: ctx.requestId,
        metadata: { attempted, ...metadata },
      });
    } catch {
      // The refusal stands even if it cannot be recorded.
      this.logger.error(`Could not record a denied ${attempted} attempt`);
    }
  }
}
