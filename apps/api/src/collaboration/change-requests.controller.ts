import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseInterceptors,
} from '@nestjs/common';
import {
  type ApprovalInbox,
  approvalInboxQuerySchema,
  applyChangeRequestInputSchema,
  type ChangeRequest,
  type ChangeRequestActivity,
  type ChangeRequestComment,
  type ChangeRequestCommentList,
  type ChangeRequestList,
  createChangeRequestInputSchema,
  createCommentInputSchema,
  listChangeRequestsQuerySchema,
  type ReviewerOptions,
  reviewerOptionsQuerySchema,
  reviewChangeRequestInputSchema,
  setReviewersInputSchema,
  updateChangeRequestInputSchema,
  updateCommentInputSchema,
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
  RequireProjectPermission,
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
import { requestIdOf } from '../common/request-id.util.js';
import { UuidParam } from '../common/uuid-param.js';
import { Idempotent } from '../idempotency/idempotency.interceptor.js';
import type { ProjectCaller } from '../intelligence/environment-access.service.js';
import { LimitSensitiveAction } from '../rate-limit/sensitive-action.guard.js';
import { ApprovalInboxService } from './approval-inbox.service.js';
import { ChangeRequestExecutor } from './change-request-executor.service.js';
import { ChangeRequestsService } from './change-requests.service.js';
import { CommentsService } from './comments.service.js';

export function callerOf(
  principal: Principal,
  workspace: AuthorizedWorkspace,
  project: AuthorizedProject,
  request: AuthenticatedRequest,
): ProjectCaller {
  return { principal, membership: workspace.membership, project, requestId: requestIdOf(request) };
}

/** Opening a change request against one environment. */
@Controller({
  path: 'workspaces/:workspaceId/projects/:projectId/environments/:environmentId/change-requests',
  version: '1',
})
@UseInterceptors(NoStoreInterceptor)
export class EnvironmentChangeRequestsController {
  constructor(private readonly requests: ChangeRequestsService) {}

  @Post()
  @Idempotent()
  @LimitSensitiveAction('change-request')
  @RequireEnvironmentPermission('change_request:create')
  create(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @Body(new ZodValidationPipe(createChangeRequestInputSchema))
    body: z.output<typeof createChangeRequestInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequest> {
    return this.requests.create(
      callerOf(principal, workspace, project, request),
      environment,
      body,
    );
  }

  @Get('reviewers')
  @RequireEnvironmentPermission('environment:read')
  reviewers(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @Query(new ZodValidationPipe(reviewerOptionsQuerySchema))
    query: z.output<typeof reviewerOptionsQuerySchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<ReviewerOptions> {
    return this.requests.reviewerOptions(
      callerOf(principal, workspace, project, request),
      environment,
      query.kind,
    );
  }
}

/**
 * Change requests of a project. The guard establishes access to the project;
 * the services then authorize the request's own environment for the caller,
 * so a request in an environment they cannot see answers 404 like a missing
 * one, and every decision is checked against that environment.
 */
@Controller({ path: 'workspaces/:workspaceId/projects/:projectId/change-requests', version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class ChangeRequestsController {
  constructor(
    private readonly requests: ChangeRequestsService,
    private readonly executor: ChangeRequestExecutor,
    private readonly comments: CommentsService,
  ) {}

  @Get()
  @RequireProjectPermission('project:read')
  @AllowArchived('workspace', 'project')
  list(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @Query(new ZodValidationPipe(listChangeRequestsQuerySchema))
    query: z.output<typeof listChangeRequestsQuerySchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequestList> {
    return this.requests.list(callerOf(principal, workspace, project, request), query);
  }

  @Get(':changeRequestId')
  @RequireProjectPermission('project:read')
  @AllowArchived('workspace', 'project')
  get(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequest> {
    return this.requests.get(callerOf(principal, workspace, project, request), id);
  }

  @Patch(':changeRequestId')
  @LimitSensitiveAction('change-request')
  @RequireProjectPermission('project:read')
  update(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @Body(new ZodValidationPipe(updateChangeRequestInputSchema))
    body: z.output<typeof updateChangeRequestInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequest> {
    return this.requests.update(callerOf(principal, workspace, project, request), id, body);
  }

  @Post(':changeRequestId/submit')
  @HttpCode(HttpStatus.OK)
  @LimitSensitiveAction('change-request')
  @RequireProjectPermission('project:read')
  submit(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequest> {
    return this.requests.submit(callerOf(principal, workspace, project, request), id);
  }

  @Post(':changeRequestId/cancel')
  @HttpCode(HttpStatus.OK)
  @LimitSensitiveAction('change-request')
  @RequireProjectPermission('project:read')
  @AllowArchived('project')
  cancel(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequest> {
    return this.requests.cancel(callerOf(principal, workspace, project, request), id);
  }

  @Post(':changeRequestId/approve')
  @HttpCode(HttpStatus.OK)
  @LimitSensitiveAction('change-request')
  @RequireProjectPermission('project:read')
  approve(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @Body(new ZodValidationPipe(reviewChangeRequestInputSchema))
    body: z.output<typeof reviewChangeRequestInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequest> {
    return this.requests.decide(
      callerOf(principal, workspace, project, request),
      id,
      'APPROVED',
      body,
    );
  }

  @Post(':changeRequestId/reject')
  @HttpCode(HttpStatus.OK)
  @LimitSensitiveAction('change-request')
  @RequireProjectPermission('project:read')
  reject(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @Body(new ZodValidationPipe(reviewChangeRequestInputSchema))
    body: z.output<typeof reviewChangeRequestInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequest> {
    return this.requests.decide(
      callerOf(principal, workspace, project, request),
      id,
      'REJECTED',
      body,
    );
  }

  /**
   * Answers 200 with the request in every outcome the run itself reached
   * (APPLIED, CONFLICTED or FAILED); the status says which. Errors are for
   * requests that never started running.
   */
  @Post(':changeRequestId/apply')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @LimitSensitiveAction('change-request')
  @RequireProjectPermission('project:read')
  apply(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @Body(new ZodValidationPipe(applyChangeRequestInputSchema))
    body: z.output<typeof applyChangeRequestInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequest> {
    return this.executor.apply(callerOf(principal, workspace, project, request), id, body);
  }

  @Put(':changeRequestId/reviewers')
  @LimitSensitiveAction('change-request')
  @RequireProjectPermission('project:read')
  setReviewers(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @Body(new ZodValidationPipe(setReviewersInputSchema))
    body: z.output<typeof setReviewersInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequest> {
    return this.requests.setReviewers(
      callerOf(principal, workspace, project, request),
      id,
      body.reviewerIds,
    );
  }

  @Get(':changeRequestId/activity')
  @RequireProjectPermission('project:read')
  @AllowArchived('workspace', 'project')
  activity(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequestActivity> {
    return this.requests.activity(callerOf(principal, workspace, project, request), id);
  }

  @Get(':changeRequestId/comments')
  @RequireProjectPermission('project:read')
  @AllowArchived('workspace', 'project')
  listComments(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequestCommentList> {
    return this.comments.list(callerOf(principal, workspace, project, request), id);
  }

  @Post(':changeRequestId/comments')
  @LimitSensitiveAction('comment')
  @RequireProjectPermission('project:read')
  comment(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @Body(new ZodValidationPipe(createCommentInputSchema))
    body: z.output<typeof createCommentInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequestComment> {
    return this.comments.create(callerOf(principal, workspace, project, request), id, body);
  }

  @Patch(':changeRequestId/comments/:commentId')
  @LimitSensitiveAction('comment')
  @RequireProjectPermission('project:read')
  editComment(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @UuidParam('commentId') commentId: string,
    @Body(new ZodValidationPipe(updateCommentInputSchema))
    body: z.output<typeof updateCommentInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequestComment> {
    return this.comments.edit(
      callerOf(principal, workspace, project, request),
      id,
      commentId,
      body.body,
    );
  }

  @Delete(':changeRequestId/comments/:commentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @LimitSensitiveAction('comment')
  @RequireProjectPermission('project:read')
  deleteComment(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @UuidParam('commentId') commentId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<void> {
    return this.comments.remove(callerOf(principal, workspace, project, request), id, commentId);
  }

  @Post(':changeRequestId/comments/:commentId/resolve')
  @HttpCode(HttpStatus.OK)
  @LimitSensitiveAction('comment')
  @RequireProjectPermission('project:read')
  resolveComment(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @UuidParam('commentId') commentId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequestComment> {
    return this.comments.setResolved(
      callerOf(principal, workspace, project, request),
      id,
      commentId,
      true,
    );
  }

  @Post(':changeRequestId/comments/:commentId/reopen')
  @HttpCode(HttpStatus.OK)
  @LimitSensitiveAction('comment')
  @RequireProjectPermission('project:read')
  reopenComment(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('changeRequestId') id: string,
    @UuidParam('commentId') commentId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<ChangeRequestComment> {
    return this.comments.setResolved(
      callerOf(principal, workspace, project, request),
      id,
      commentId,
      false,
    );
  }
}

/** The workspace inbox: everything waiting on the caller, from every project they can see. */
@Controller({ path: 'workspaces/:workspaceId/approvals', version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class ApprovalInboxController {
  constructor(private readonly inbox: ApprovalInboxService) {}

  @Get()
  @RequireWorkspacePermission('workspace:read')
  @AllowArchivedWorkspace()
  list(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @Query(new ZodValidationPipe(approvalInboxQuerySchema))
    query: z.output<typeof approvalInboxQuerySchema>,
  ): Promise<ApprovalInbox> {
    return this.inbox.list(workspace, principal.userId, query);
  }
}
