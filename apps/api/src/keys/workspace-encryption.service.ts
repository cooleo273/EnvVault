import { HttpStatus, Injectable } from '@nestjs/common';
import { KEK_PROVIDER_ID } from '@envvault/crypto';
import { createRepositories } from '@envvault/database';
import {
  AUTH_ERROR_CODES,
  type KeyProviderCheck,
  type RotateWorkspaceKeyResult,
  type WorkspaceEncryption,
  type WorkspaceKeyProviderOptions,
} from '@envvault/shared';
import type { AuthorizedWorkspace, Principal } from '../auth/principal.js';
import { ApiException } from '../common/api-exception.js';
import { DatabaseService } from '../database/database.service.js';
import { KeyManagementService } from '../encryption/key-management.service.js';
import { SensitiveRateLimiter } from '../rate-limit/sensitive-rate-limiter.js';
import { WorkspaceKeyChangeService } from './workspace-key-change.service.js';
import {
  publicTransitSettings,
  type StoredTransitSettings,
  WorkspaceRootsService,
} from './workspace-roots.service.js';

const READ = 'workspace_key:read';
const MANAGE = 'workspace_key:manage';

const forbidden = () =>
  new ApiException(
    HttpStatus.FORBIDDEN,
    'FORBIDDEN',
    'You do not have permission to perform this action',
  );

/**
 * What a person may see and do about the key that protects a workspace.
 * Nothing here returns a key, a wrapped key or a credential, and changing the
 * provider is not here at all: that is a change request.
 */
@Injectable()
export class WorkspaceEncryptionService {
  constructor(
    private readonly database: DatabaseService,
    private readonly keys: KeyManagementService,
    private readonly roots: WorkspaceRootsService,
    private readonly changes: WorkspaceKeyChangeService,
    private readonly limiter: SensitiveRateLimiter,
  ) {}

  private get repos() {
    return createRepositories(this.database.client);
  }

  private can(workspace: AuthorizedWorkspace, permission: string): boolean {
    return workspace.membership.permissions.includes(permission);
  }

  private requireRead(workspace: AuthorizedWorkspace): void {
    if (!this.can(workspace, READ) && !this.can(workspace, MANAGE)) throw forbidden();
  }

  private async requireManageWithStepUp(
    workspace: AuthorizedWorkspace,
    principal: Principal,
    action: string,
  ): Promise<void> {
    const event = {
      workspaceId: workspace.scope.workspaceId,
      actorUserId: principal.userId,
      action,
      resourceType: 'workspace',
      resourceId: workspace.scope.workspaceId,
    };
    if (!this.can(workspace, MANAGE)) {
      await this.repos.audit.append({ ...event, outcome: 'DENIED' });
      throw forbidden();
    }
    if (!(await this.repos.authState.findActiveStepUpExpiry(principal.userId))) {
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        AUTH_ERROR_CODES.STEP_UP_REQUIRED,
        'Confirm your password to continue',
      );
    }
    await this.limiter.consume({ userId: principal.userId, action: 'change-request' });
  }

  async status(workspace: AuthorizedWorkspace): Promise<WorkspaceEncryption> {
    this.requireRead(workspace);
    const workspaceId = workspace.scope.workspaceId;
    const repos = this.repos;
    const mode = !this.keys.isConfigured
      ? 'disabled'
      : this.keys.usesExternalProvider
        ? 'workspace_keys'
        : 'keyring';
    const [config, versions, open] = await Promise.all([
      repos.workspaceKeyConfigs.get(workspaceId),
      repos.workspaceKeys.versions(workspaceId),
      repos.changeRequests.openWorkspaceRequest(workspaceId),
    ]);
    const active = versions.at(-1) ?? null;
    const onCustomerKey = config?.provider === 'VAULT_TRANSIT';
    const settings = onCustomerKey
      ? publicTransitSettings(config.settings as unknown as StoredTransitSettings)
      : {};
    // A customer's provider reports through its last use. The platform's is shared by
    // every workspace and has no row of its own to report in, so it is asked.
    const status = onCustomerKey
      ? config.status === 'UNREACHABLE' || config.status === 'DENIED'
        ? config.status
        : 'ACTIVE'
      : mode === 'workspace_keys' && !(await this.keys.rootKeyUsable())
        ? 'UNREACHABLE'
        : 'ACTIVE';
    return {
      mode,
      provider: config?.provider ?? 'PLATFORM',
      settings,
      status,
      lastCheckedAt: config?.lastCheckedAt?.toISOString() ?? null,
      lastErrorCode: config?.lastErrorCode ?? null,
      keyVersions: versions.length,
      activeKeyVersion: active?.keyVersion ?? null,
      envelopesToRewrap: active
        ? await repos.keyMigration.countNotOnKey(workspaceId, KEK_PROVIDER_ID, active.keyId)
        : 0,
      previousWrappingExpiresAt: config?.previousWrappingExpiresAt?.toISOString() ?? null,
      openChangeRequestId: open?.id ?? null,
      can: { manage: this.can(workspace, MANAGE) },
    };
  }

  async providers(workspace: AuthorizedWorkspace): Promise<WorkspaceKeyProviderOptions> {
    this.requireRead(workspace);
    const config = await this.repos.workspaceKeyConfigs.get(workspace.scope.workspaceId);
    const current = config?.provider ?? 'PLATFORM';
    const workspaceKeys = this.roots.workspaceKeys !== null;
    return {
      items: [
        {
          provider: 'PLATFORM',
          name: 'Platform key',
          description: 'The key this EnvVault installation holds for every workspace.',
          available: true,
          unavailableReason: null,
          current: current === 'PLATFORM',
        },
        {
          provider: 'VAULT_TRANSIT',
          name: 'Your own Vault or OpenBao Transit key',
          description:
            'A Transit key in an instance you run. If you revoke access, this workspace can no longer be read.',
          available: this.roots.customerKeysEnabled,
          unavailableReason: this.roots.customerKeysEnabled
            ? null
            : workspaceKeys
              ? 'Customer managed keys are turned off in this installation.'
              : 'This installation does not use workspace keys.',
          current: current === 'VAULT_TRANSIT',
        },
      ],
    };
  }

  /** Tries proposed settings against the provider. Saves nothing and returns a category only. */
  async check(
    workspace: AuthorizedWorkspace,
    principal: Principal,
    settings: Record<string, unknown>,
  ): Promise<KeyProviderCheck> {
    await this.requireManageWithStepUp(workspace, principal, 'encryption.provider_check');
    const result = await this.changes.check(settings);
    await this.repos.audit.append({
      workspaceId: workspace.scope.workspaceId,
      actorUserId: principal.userId,
      action: 'encryption.provider_check',
      outcome: result.ok ? 'SUCCESS' : 'FAILURE',
      resourceType: 'workspace',
      resourceId: workspace.scope.workspaceId,
      metadata: { reason: result.reason },
    });
    return result;
  }

  /** A new version of the workspace key under its current provider. */
  async rotate(
    workspace: AuthorizedWorkspace,
    principal: Principal,
  ): Promise<RotateWorkspaceKeyResult> {
    await this.requireManageWithStepUp(workspace, principal, 'encryption.kek_rotated');
    const workspaceId = workspace.scope.workspaceId;
    const result = await this.changes.rotate(workspaceId);
    await this.repos.audit.append({
      workspaceId,
      actorUserId: principal.userId,
      action: 'encryption.kek_rotated',
      outcome: 'SUCCESS',
      resourceType: 'workspace',
      resourceId: workspaceId,
      metadata: { keyVersion: result.activeKeyVersion, rewrapped: result.rewrapped },
    });
    return result;
  }
}
