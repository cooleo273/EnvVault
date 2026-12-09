import { Body, Controller, Get, HttpCode, Post, Query, Req, UseInterceptors } from '@nestjs/common';
import {
  createWorkspaceKeyChangeInputSchema,
  paginationQuerySchema,
  reviewChangeRequestInputSchema,
  type WorkspaceChangeRequest,
  type WorkspaceChangeRequestList,
} from '@envvault/shared';
import type { z } from 'zod';
import {
  CurrentPrincipal,
  CurrentWorkspace,
  RequireWorkspacePermission,
} from '../auth/auth.decorators.js';
import type { AuthenticatedRequest, AuthorizedWorkspace, Principal } from '../auth/principal.js';
import { NoStoreInterceptor } from '../common/no-store.interceptor.js';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe.js';
import { requestIdOf } from '../common/request-id.util.js';
import { UuidParam } from '../common/uuid-param.js';
import { ChangeRequestsService } from './change-requests.service.js';
import type { WorkspaceCaller } from './workspace-requests.js';

/**
 * Change requests that belong to the workspace itself. A second mount point
 * for the same service as requests about an environment, which are nested
 * under a project and cannot hold these.
 *
 * The guard asks for `workspace:read` only. Seeing a request takes
 * `workspace_key:read` or `workspace_key:manage`; proposing, deciding and
 * cancelling take `workspace_key:manage`. The service checks and audits each.
 * No route here returns a credential.
 */
@Controller({ path: 'workspaces/:workspaceId/change-requests', version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class WorkspaceChangeRequestsController {
  constructor(private readonly requests: ChangeRequestsService) {}

  private caller(
    principal: Principal,
    workspace: AuthorizedWorkspace,
    request: AuthenticatedRequest,
  ): WorkspaceCaller {
    return { principal, workspace, requestId: requestIdOf(request) };
  }

  @Get()
  @RequireWorkspacePermission('workspace:read')
  list(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @Req() request: AuthenticatedRequest,
    @Query(new ZodValidationPipe(paginationQuerySchema))
    query: z.output<typeof paginationQuerySchema>,
  ): Promise<WorkspaceChangeRequestList> {
    return this.requests.workspaceRequests.list(this.caller(principal, workspace, request), query);
  }

  @Post()
  @RequireWorkspacePermission('workspace:read')
  create(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @Req() request: AuthenticatedRequest,
    @Body(new ZodValidationPipe(createWorkspaceKeyChangeInputSchema))
    input: z.output<typeof createWorkspaceKeyChangeInputSchema>,
  ): Promise<WorkspaceChangeRequest> {
    return this.requests.workspaceRequests.create(
      this.caller(principal, workspace, request),
      input,
    );
  }

  @Get(':changeRequestId')
  @RequireWorkspacePermission('workspace:read')
  get(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @Req() request: AuthenticatedRequest,
    @UuidParam('changeRequestId') id: string,
  ): Promise<WorkspaceChangeRequest> {
    return this.requests.workspaceRequests.get(this.caller(principal, workspace, request), id);
  }

  @Post(':changeRequestId/approve')
  @HttpCode(200)
  @RequireWorkspacePermission('workspace:read')
  approve(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @Req() request: AuthenticatedRequest,
    @UuidParam('changeRequestId') id: string,
    @Body(new ZodValidationPipe(reviewChangeRequestInputSchema))
    input: z.output<typeof reviewChangeRequestInputSchema>,
  ): Promise<WorkspaceChangeRequest> {
    return this.requests.workspaceRequests.decide(
      this.caller(principal, workspace, request),
      id,
      'APPROVED',
      input,
    );
  }

  @Post(':changeRequestId/reject')
  @HttpCode(200)
  @RequireWorkspacePermission('workspace:read')
  reject(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @Req() request: AuthenticatedRequest,
    @UuidParam('changeRequestId') id: string,
    @Body(new ZodValidationPipe(reviewChangeRequestInputSchema))
    input: z.output<typeof reviewChangeRequestInputSchema>,
  ): Promise<WorkspaceChangeRequest> {
    return this.requests.workspaceRequests.decide(
      this.caller(principal, workspace, request),
      id,
      'REJECTED',
      input,
    );
  }

  @Post(':changeRequestId/cancel')
  @HttpCode(200)
  @RequireWorkspacePermission('workspace:read')
  cancel(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @Req() request: AuthenticatedRequest,
    @UuidParam('changeRequestId') id: string,
  ): Promise<WorkspaceChangeRequest> {
    return this.requests.workspaceRequests.cancel(this.caller(principal, workspace, request), id);
  }
}
