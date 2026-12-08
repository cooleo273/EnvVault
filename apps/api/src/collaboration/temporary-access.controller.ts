import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  UseInterceptors,
} from '@nestjs/common';
import {
  grantTemporaryAccessInputSchema,
  listTemporaryAccessQuerySchema,
  type RequestedTemporaryAccess,
  requestTemporaryAccessInputSchema,
  type TemporaryAccessGrant,
  type TemporaryAccessList,
  type TemporaryAccessOptions,
} from '@envvault/shared';
import type { z } from 'zod';
import {
  AllowArchived,
  AllowArchivedWorkspace,
  CurrentEnvironment,
  CurrentPrincipal,
  CurrentProject,
  CurrentWorkspace,
  RequireEnvironmentPermission,
  RequireWorkspacePermission,
} from '../auth/auth.decorators.js';
import type {
  AuthenticatedRequest,
  AuthorizedEnvironment,
  AuthorizedProject,
  AuthorizedWorkspace,
  Principal,
} from '../auth/principal.js';
import { NoStoreInterceptor } from '../common/no-store.interceptor.js';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe.js';
import { UuidParam } from '../common/uuid-param.js';
import { LimitSensitiveAction } from '../rate-limit/sensitive-action.guard.js';
import { callerOf } from './change-requests.controller.js';
import { TemporaryAccessService } from './temporary-access.service.js';

/**
 * Temporary access to one environment. Granting follows the rules of the
 * plain access routes (`access_policy:manage`, plus `environment:protect` on
 * a protected environment, never to oneself); asking only needs to see the
 * environment, and ending one's own access needs nothing more.
 */
@Controller({
  path: 'workspaces/:workspaceId/projects/:projectId/environments/:environmentId/temporary-access',
  version: '1',
})
@UseInterceptors(NoStoreInterceptor)
export class EnvironmentTemporaryAccessController {
  constructor(private readonly service: TemporaryAccessService) {}

  @Get('options')
  @RequireEnvironmentPermission('environment:read')
  options(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @Req() request: AuthenticatedRequest,
  ): Promise<TemporaryAccessOptions> {
    return this.service.options(callerOf(principal, workspace, project, request), environment);
  }

  @Post()
  @LimitSensitiveAction('access-change')
  @RequireEnvironmentPermission('access_policy:manage')
  grant(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @Body(new ZodValidationPipe(grantTemporaryAccessInputSchema))
    body: z.output<typeof grantTemporaryAccessInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<TemporaryAccessGrant> {
    return this.service.grant(callerOf(principal, workspace, project, request), environment, body);
  }

  @Post('requests')
  @LimitSensitiveAction('change-request')
  @RequireEnvironmentPermission('environment:read')
  request(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @Body(new ZodValidationPipe(requestTemporaryAccessInputSchema))
    body: z.output<typeof requestTemporaryAccessInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<RequestedTemporaryAccess> {
    return this.service.request(
      callerOf(principal, workspace, project, request),
      environment,
      body,
    );
  }

  @Delete(':grantId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @LimitSensitiveAction('access-change')
  @RequireEnvironmentPermission('environment:read')
  @AllowArchived('environment')
  revoke(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('grantId') grantId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<void> {
    return this.service.revoke(
      callerOf(principal, workspace, project, request),
      environment,
      grantId,
    );
  }
}

/** Temporary access across a workspace: what the caller manages, and what they hold. */
@Controller({ path: 'workspaces/:workspaceId/temporary-access', version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class TemporaryAccessController {
  constructor(private readonly service: TemporaryAccessService) {}

  @Get()
  @RequireWorkspacePermission('workspace:read')
  @AllowArchivedWorkspace()
  list(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @Query(new ZodValidationPipe(listTemporaryAccessQuerySchema))
    query: z.output<typeof listTemporaryAccessQuerySchema>,
  ): Promise<TemporaryAccessList> {
    return this.service.list(workspace, principal.userId, query);
  }
}
