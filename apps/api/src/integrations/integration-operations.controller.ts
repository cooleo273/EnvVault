import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Query,
  Req,
  UseInterceptors,
} from '@nestjs/common';
import {
  approvalQuerySchema,
  type AutomationRule,
  type AutomationRuleList,
  createAutomationRuleInputSchema,
  createSyncJobInputSchema,
  decideApprovalInputSchema,
  type DriftReport,
  type IntegrationApproval,
  type IntegrationApprovalList,
  type IntegrationHealth,
  type IntegrationSummary,
  type Paginated,
  paginationQuerySchema,
  type SyncAttempt,
  type SyncJob,
  syncJobQuerySchema,
  updateAutomationRuleInputSchema,
} from '@envvault/shared';
import type { z } from 'zod';
import {
  AllowArchived,
  CurrentPrincipal,
  CurrentProject,
  CurrentWorkspace,
  RequireProjectPermission,
  RequireStepUp,
} from '../auth/auth.decorators.js';
import type {
  AuthenticatedRequest,
  AuthorizedProject,
  AuthorizedWorkspace,
  Principal,
} from '../auth/principal.js';
import { NoStoreInterceptor } from '../common/no-store.interceptor.js';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe.js';
import { UuidParam } from '../common/uuid-param.js';
import { Idempotent } from '../idempotency/idempotency.interceptor.js';
import { AutomationService } from './automation.service.js';
import { IntegrationApprovalsService } from './integration-approvals.service.js';
import { IntegrationHealthService } from './integration-health.service.js';
import { IntegrationSummaryService } from './integration-summary.service.js';
import { IntegrationSyncService } from './integration-sync.service.js';
import { callerOf, idempotencyKeyOf } from './integrations.controller.js';

/**
 * The control layer over a project's integrations: dashboard summary, job
 * history, retries, automation rules, approvals and drift. People only, like
 * the rest of the integrations API. Reading needs `integration:read`; changing
 * needs `integration:manage`. Approvals are open to `project:read` at the route,
 * because a dedicated reviewer holds no integration permission: the service
 * shows them only what they can review and checks `change_request:review` on
 * the target environment.
 */
@Controller({ path: 'workspaces/:workspaceId/projects/:projectId/integrations', version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class IntegrationOperationsController {
  constructor(
    private readonly summaries: IntegrationSummaryService,
    private readonly sync: IntegrationSyncService,
    private readonly health: IntegrationHealthService,
    private readonly automation: AutomationService,
    private readonly approvals: IntegrationApprovalsService,
  ) {}

  @Get('summary')
  @RequireProjectPermission('integration:read')
  @AllowArchived('workspace', 'project')
  summary(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @Req() request: AuthenticatedRequest,
  ): Promise<IntegrationSummary> {
    return this.summaries.summary(callerOf(principal, workspace, project, request));
  }

  /* ------------------------------------------------------------------- jobs */

  @Get('jobs')
  @RequireProjectPermission('integration:read')
  @AllowArchived('workspace', 'project')
  jobs(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @Query(new ZodValidationPipe(syncJobQuerySchema)) query: z.output<typeof syncJobQuerySchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<Paginated<SyncJob>> {
    return this.sync.listJobs(callerOf(principal, workspace, project, request), query);
  }

  @Get('jobs/:jobId')
  @RequireProjectPermission('integration:read')
  @AllowArchived('workspace', 'project')
  job(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('jobId') jobId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<SyncJob> {
    return this.sync.job(callerOf(principal, workspace, project, request), jobId);
  }

  @Get('jobs/:jobId/attempts')
  @RequireProjectPermission('integration:read')
  @AllowArchived('workspace', 'project')
  attempts(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('jobId') jobId: string,
    @Query(new ZodValidationPipe(paginationQuerySchema))
    query: z.output<typeof paginationQuerySchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<Paginated<SyncAttempt>> {
    return this.sync.attempts(callerOf(principal, workspace, project, request), jobId, query);
  }

  @Post('jobs/:jobId/cancel')
  @RequireProjectPermission('integration:manage')
  @HttpCode(HttpStatus.OK)
  cancel(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('jobId') jobId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<SyncJob> {
    return this.sync.cancel(callerOf(principal, workspace, project, request), jobId);
  }

  @Post('jobs/:jobId/retry')
  @RequireProjectPermission('integration:manage')
  @RequireStepUp()
  @HttpCode(HttpStatus.ACCEPTED)
  retry(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('jobId') jobId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<SyncJob> {
    return this.sync.retry(callerOf(principal, workspace, project, request), jobId);
  }

  @Post(':integrationId/mappings/:mappingId/jobs')
  @RequireProjectPermission('integration:manage')
  @RequireStepUp()
  @Idempotent()
  @HttpCode(HttpStatus.ACCEPTED)
  createJob(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('integrationId') integrationId: string,
    @UuidParam('mappingId') mappingId: string,
    @Body(new ZodValidationPipe(createSyncJobInputSchema))
    body: z.output<typeof createSyncJobInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<SyncJob> {
    return this.sync.createJob(
      callerOf(principal, workspace, project, request),
      integrationId,
      mappingId,
      body,
      idempotencyKeyOf(request),
    );
  }

  @Post(':integrationId/mappings/:mappingId/reconcile/preview')
  @RequireProjectPermission('integration:read')
  @HttpCode(HttpStatus.OK)
  reconcilePreview(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('integrationId') integrationId: string,
    @UuidParam('mappingId') mappingId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<DriftReport> {
    return this.sync.reconcilePreview(
      callerOf(principal, workspace, project, request),
      integrationId,
      mappingId,
    );
  }

  @Get(':integrationId/health')
  @RequireProjectPermission('integration:read')
  @AllowArchived('workspace', 'project')
  connectionHealth(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('integrationId') integrationId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<IntegrationHealth> {
    return this.health.health(callerOf(principal, workspace, project, request), integrationId);
  }

  /* ------------------------------------------------------------------ rules */

  @Get('automation-rules')
  @RequireProjectPermission('integration:read')
  @AllowArchived('workspace', 'project')
  rules(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @Req() request: AuthenticatedRequest,
  ): Promise<AutomationRuleList> {
    return this.automation.list(callerOf(principal, workspace, project, request));
  }

  @Post('automation-rules')
  @RequireProjectPermission('integration:manage')
  @RequireStepUp()
  createRule(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @Body(new ZodValidationPipe(createAutomationRuleInputSchema))
    body: z.output<typeof createAutomationRuleInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<AutomationRule> {
    return this.automation.create(callerOf(principal, workspace, project, request), body);
  }

  @Get('automation-rules/:ruleId')
  @RequireProjectPermission('integration:read')
  @AllowArchived('workspace', 'project')
  rule(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('ruleId') ruleId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<AutomationRule> {
    return this.automation.get(callerOf(principal, workspace, project, request), ruleId);
  }

  @Patch('automation-rules/:ruleId')
  @RequireProjectPermission('integration:manage')
  @RequireStepUp()
  updateRule(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('ruleId') ruleId: string,
    @Body(new ZodValidationPipe(updateAutomationRuleInputSchema))
    body: z.output<typeof updateAutomationRuleInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<AutomationRule> {
    return this.automation.update(callerOf(principal, workspace, project, request), ruleId, body);
  }

  @Delete('automation-rules/:ruleId')
  @RequireProjectPermission('integration:manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteRule(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('ruleId') ruleId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<void> {
    await this.automation.delete(callerOf(principal, workspace, project, request), ruleId);
  }

  @Post('automation-rules/:ruleId/run')
  @RequireProjectPermission('integration:manage')
  @RequireStepUp()
  @HttpCode(HttpStatus.ACCEPTED)
  runRule(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('ruleId') ruleId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<SyncJob> {
    return this.automation.runNow(callerOf(principal, workspace, project, request), ruleId);
  }

  @Post('automation-rules/:ruleId/policy-request')
  @RequireProjectPermission('integration:manage')
  @RequireStepUp()
  requestPolicy(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('ruleId') ruleId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<IntegrationApproval> {
    return this.automation.requestPolicy(callerOf(principal, workspace, project, request), ruleId);
  }

  /* -------------------------------------------------------------- approvals */

  @Get('approvals')
  @RequireProjectPermission('project:read')
  @AllowArchived('workspace', 'project')
  listApprovals(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @Query(new ZodValidationPipe(approvalQuerySchema)) query: z.output<typeof approvalQuerySchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<IntegrationApprovalList> {
    return this.approvals.list(callerOf(principal, workspace, project, request), query.status);
  }

  @Get('approvals/:approvalId')
  @RequireProjectPermission('project:read')
  @AllowArchived('workspace', 'project')
  approval(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('approvalId') approvalId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<IntegrationApproval> {
    return this.approvals.get(callerOf(principal, workspace, project, request), approvalId);
  }

  @Post('approvals/:approvalId/approve')
  @RequireProjectPermission('project:read')
  @RequireStepUp()
  @HttpCode(HttpStatus.OK)
  approve(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('approvalId') approvalId: string,
    @Body(new ZodValidationPipe(decideApprovalInputSchema))
    body: z.output<typeof decideApprovalInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<IntegrationApproval> {
    return this.approvals.decide(
      callerOf(principal, workspace, project, request),
      approvalId,
      'APPROVED',
      body.comment,
    );
  }

  @Post('approvals/:approvalId/deny')
  @RequireProjectPermission('project:read')
  @HttpCode(HttpStatus.OK)
  deny(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('approvalId') approvalId: string,
    @Body(new ZodValidationPipe(decideApprovalInputSchema))
    body: z.output<typeof decideApprovalInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<IntegrationApproval> {
    return this.approvals.decide(
      callerOf(principal, workspace, project, request),
      approvalId,
      'REJECTED',
      body.comment,
    );
  }

  @Post('approvals/:approvalId/cancel')
  @RequireProjectPermission('integration:manage')
  @HttpCode(HttpStatus.OK)
  cancelApproval(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @UuidParam('approvalId') approvalId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<IntegrationApproval> {
    return this.approvals.cancel(callerOf(principal, workspace, project, request), approvalId);
  }
}
