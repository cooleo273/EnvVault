import { Body, Controller, Get, HttpCode, Post, UseInterceptors } from '@nestjs/common';
import {
  checkKeyProviderInputSchema,
  type KeyProviderCheck,
  type RotateWorkspaceKeyResult,
  type WorkspaceEncryption,
  type WorkspaceKeyProviderOptions,
} from '@envvault/shared';
import type { z } from 'zod';
import {
  CurrentPrincipal,
  CurrentWorkspace,
  RequireWorkspacePermission,
} from '../auth/auth.decorators.js';
import type { AuthorizedWorkspace, Principal } from '../auth/principal.js';
import { NoStoreInterceptor } from '../common/no-store.interceptor.js';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe.js';
import { WorkspaceEncryptionService } from './workspace-encryption.service.js';

/**
 * The key that protects a workspace: which provider holds it, how it is
 * doing, and two things its holders may do directly. Changing the provider is
 * a change request, under `/workspaces/:workspaceId/change-requests`.
 *
 * The guard asks for `workspace:read`; the service asks for
 * `workspace_key:read` or `workspace_key:manage`. No route returns a key, a
 * wrapped key, a credential or what a provider answered.
 */
@Controller({ path: 'workspaces/:workspaceId/encryption', version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class WorkspaceEncryptionController {
  constructor(private readonly encryption: WorkspaceEncryptionService) {}

  @Get()
  @RequireWorkspacePermission('workspace:read')
  status(@CurrentWorkspace() workspace: AuthorizedWorkspace): Promise<WorkspaceEncryption> {
    return this.encryption.status(workspace);
  }

  @Get('providers')
  @RequireWorkspacePermission('workspace:read')
  providers(
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
  ): Promise<WorkspaceKeyProviderOptions> {
    return this.encryption.providers(workspace);
  }

  @Post('check')
  @HttpCode(200)
  @RequireWorkspacePermission('workspace:read')
  check(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @Body(new ZodValidationPipe(checkKeyProviderInputSchema))
    input: z.output<typeof checkKeyProviderInputSchema>,
  ): Promise<KeyProviderCheck> {
    return this.encryption.check(workspace, principal, input.settings);
  }

  @Post('rotate')
  @HttpCode(200)
  @RequireWorkspacePermission('workspace:read')
  rotate(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
  ): Promise<RotateWorkspaceKeyResult> {
    return this.encryption.rotate(workspace, principal);
  }
}
