import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseInterceptors,
} from '@nestjs/common';
import {
  type DetectionRuleList,
  type LifecycleDefaults,
  lifecycleDefaultsInputSchema,
  type LifecycleEntry,
  type LifecycleList,
  lifecyclePolicyInputSchema,
  lifecycleQuerySchema,
  type LifecycleSummary,
  requestRotationInputSchema,
  retryRotationInputSchema,
  type Rotation,
  type RotationDetail,
  type RotationList,
  type RotationPreview,
  type RotationProviderList,
  rotationQuerySchema,
  type SecurityAlert,
  type SecurityAlertList,
  securityAlertQuerySchema,
  type SecuritySummary,
  securitySummaryQuerySchema,
  updateDetectionRuleInputSchema,
  updateSecurityAlertInputSchema,
  type VerificationResult,
} from '@envvault/shared';
import type { z } from 'zod';
import {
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
import { callerOf } from '../collaboration/change-requests.controller.js';
import { NoStoreInterceptor } from '../common/no-store.interceptor.js';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe.js';
import { requestIdOf } from '../common/request-id.util.js';
import { UuidParam } from '../common/uuid-param.js';
import { LifecycleService } from './lifecycle.service.js';
import { RotationService } from './rotation.service.js';
import { SecurityAlertsService } from './security-alerts.service.js';

const ENVIRONMENT = 'workspaces/:workspaceId/projects/:projectId/environments/:environmentId';

/**
 * Lifecycle of the credentials in one environment. The guard asks for
 * `secret:list` (the caller can see the variable at all). Changing a policy
 * takes `rotation_policy:manage` on the project and starting a rotation takes
 * `secret:rotate` on the environment; the services check and audit both.
 * No route here returns a value.
 */
@Controller({ path: ENVIRONMENT, version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class EnvironmentLifecycleController {
  constructor(
    private readonly lifecycle: LifecycleService,
    private readonly rotations: RotationService,
  ) {}

  @Get('lifecycle')
  @RequireEnvironmentPermission('secret:list')
  list(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @Query(new ZodValidationPipe(lifecycleQuerySchema))
    query: z.output<typeof lifecycleQuerySchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<LifecycleList> {
    return this.lifecycle.listEnvironment(
      callerOf(principal, workspace, project, request),
      environment,
      query,
    );
  }

  @Get('lifecycle/defaults')
  @RequireEnvironmentPermission('secret:list')
  defaults(@CurrentEnvironment() environment: AuthorizedEnvironment): Promise<LifecycleDefaults> {
    return this.lifecycle.defaults(environment);
  }

  @Put('lifecycle/defaults')
  @RequireEnvironmentPermission('secret:list')
  putDefaults(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @Body(new ZodValidationPipe(lifecycleDefaultsInputSchema))
    body: z.output<typeof lifecycleDefaultsInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<LifecycleDefaults> {
    return this.lifecycle.putDefaults(
      callerOf(principal, workspace, project, request),
      environment,
      body,
    );
  }

  @Get('rotations')
  @RequireEnvironmentPermission('secret:list')
  environmentRotations(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @Query(new ZodValidationPipe(rotationQuerySchema)) query: z.output<typeof rotationQuerySchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<RotationList> {
    return this.rotations.list(
      callerOf(principal, workspace, project, request),
      environment,
      undefined,
      query,
    );
  }

  @Get('rotations/:rotationId')
  @RequireEnvironmentPermission('secret:list')
  rotation(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('rotationId') rotationId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<RotationDetail> {
    return this.rotations.get(
      callerOf(principal, workspace, project, request),
      environment,
      rotationId,
    );
  }

  @Post('rotations/:rotationId/cancel')
  @HttpCode(HttpStatus.OK)
  @RequireEnvironmentPermission('secret:list')
  cancel(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('rotationId') rotationId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<RotationDetail> {
    return this.rotations.cancel(
      callerOf(principal, workspace, project, request),
      environment,
      rotationId,
    );
  }

  /** Never idempotent by key: a manual retry carries a value, which must not be stored with a key. */
  @Post('rotations/:rotationId/retry')
  @HttpCode(HttpStatus.OK)
  @RequireEnvironmentPermission('secret:list')
  retry(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('rotationId') rotationId: string,
    @Body(new ZodValidationPipe(retryRotationInputSchema))
    body: z.output<typeof retryRotationInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<Rotation> {
    return this.rotations.retry(
      callerOf(principal, workspace, project, request),
      environment,
      rotationId,
      body,
    );
  }

  @Get('secrets/:secretId/lifecycle')
  @RequireEnvironmentPermission('secret:list')
  entry(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('secretId') secretId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<LifecycleEntry> {
    return this.lifecycle.entry(
      callerOf(principal, workspace, project, request),
      environment,
      secretId,
    );
  }

  @Put('secrets/:secretId/lifecycle')
  @RequireEnvironmentPermission('secret:list')
  putPolicy(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('secretId') secretId: string,
    @Body(new ZodValidationPipe(lifecyclePolicyInputSchema))
    body: z.output<typeof lifecyclePolicyInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<LifecycleEntry> {
    return this.lifecycle.putPolicy(
      callerOf(principal, workspace, project, request),
      environment,
      secretId,
      body,
    );
  }

  @Delete('secrets/:secretId/lifecycle')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireEnvironmentPermission('secret:list')
  deletePolicy(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('secretId') secretId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<void> {
    return this.lifecycle.deletePolicy(
      callerOf(principal, workspace, project, request),
      environment,
      secretId,
    );
  }

  @Post('secrets/:secretId/lifecycle/pause')
  @HttpCode(HttpStatus.OK)
  @RequireEnvironmentPermission('secret:list')
  pause(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('secretId') secretId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<LifecycleEntry> {
    return this.lifecycle.setPaused(
      callerOf(principal, workspace, project, request),
      environment,
      secretId,
      true,
    );
  }

  @Post('secrets/:secretId/lifecycle/resume')
  @HttpCode(HttpStatus.OK)
  @RequireEnvironmentPermission('secret:list')
  resume(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('secretId') secretId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<LifecycleEntry> {
    return this.lifecycle.setPaused(
      callerOf(principal, workspace, project, request),
      environment,
      secretId,
      false,
    );
  }

  @Post('secrets/:secretId/lifecycle/verify')
  @HttpCode(HttpStatus.OK)
  @RequireEnvironmentPermission('secret:list')
  verify(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('secretId') secretId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<VerificationResult> {
    return this.lifecycle.verify(
      callerOf(principal, workspace, project, request),
      environment,
      secretId,
    );
  }

  @Get('secrets/:secretId/rotations/preview')
  @RequireEnvironmentPermission('secret:list')
  preview(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('secretId') secretId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<RotationPreview> {
    return this.rotations.preview(
      callerOf(principal, workspace, project, request),
      environment,
      secretId,
    );
  }

  @Get('secrets/:secretId/rotations')
  @RequireEnvironmentPermission('secret:list')
  history(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('secretId') secretId: string,
    @Query(new ZodValidationPipe(rotationQuerySchema)) query: z.output<typeof rotationQuerySchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<RotationList> {
    return this.rotations.list(
      callerOf(principal, workspace, project, request),
      environment,
      secretId,
      query,
    );
  }

  /** Never idempotent by key: a manual request carries the replacement value. */
  @Post('secrets/:secretId/rotations')
  @RequireEnvironmentPermission('secret:list')
  request(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('secretId') secretId: string,
    @Body(new ZodValidationPipe(requestRotationInputSchema))
    body: z.output<typeof requestRotationInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<Rotation> {
    return this.rotations.request(
      callerOf(principal, workspace, project, request),
      environment,
      secretId,
      body,
    );
  }
}

/** Lifecycle across the workspace. Lists and counts cover only what the caller can list. */
@Controller({ path: 'workspaces/:workspaceId/lifecycle', version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class WorkspaceLifecycleController {
  constructor(private readonly lifecycle: LifecycleService) {}

  @Get()
  @RequireWorkspacePermission('workspace:read')
  @AllowArchivedWorkspace()
  list(
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @Query(new ZodValidationPipe(lifecycleQuerySchema))
    query: z.output<typeof lifecycleQuerySchema>,
  ): Promise<LifecycleList> {
    return this.lifecycle.list(workspace, query);
  }

  @Get('summary')
  @RequireWorkspacePermission('workspace:read')
  @AllowArchivedWorkspace()
  summary(@CurrentWorkspace() workspace: AuthorizedWorkspace): Promise<LifecycleSummary> {
    return this.lifecycle.summary(workspace);
  }

  @Get('providers')
  @RequireWorkspacePermission('workspace:read')
  @AllowArchivedWorkspace()
  providers(): RotationProviderList {
    return this.lifecycle.providerList();
  }
}

/**
 * Security alerts and monitoring. Reading takes `audit:read`, the permission
 * that already opens the workspace's audit log; changing an alert or a rule
 * takes `security_alert:manage`, checked by the service.
 */
@Controller({ path: 'workspaces/:workspaceId/security', version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class SecurityMonitoringController {
  constructor(private readonly alerts: SecurityAlertsService) {}

  @Get('alerts')
  @RequireWorkspacePermission('audit:read')
  @AllowArchivedWorkspace()
  list(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @Query(new ZodValidationPipe(securityAlertQuerySchema))
    query: z.output<typeof securityAlertQuerySchema>,
  ): Promise<SecurityAlertList> {
    return this.alerts.list(workspace, principal, query);
  }

  @Get('alerts/:alertId')
  @RequireWorkspacePermission('audit:read')
  @AllowArchivedWorkspace()
  get(
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @UuidParam('alertId') alertId: string,
  ): Promise<SecurityAlert> {
    return this.alerts.get(workspace, alertId);
  }

  @Patch('alerts/:alertId')
  @RequireWorkspacePermission('audit:read')
  update(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @UuidParam('alertId') alertId: string,
    @Body(new ZodValidationPipe(updateSecurityAlertInputSchema))
    body: z.output<typeof updateSecurityAlertInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<SecurityAlert> {
    return this.alerts.update(workspace, principal, alertId, body, requestIdOf(request));
  }

  @Get('summary')
  @RequireWorkspacePermission('audit:read')
  @AllowArchivedWorkspace()
  summary(
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @Query(new ZodValidationPipe(securitySummaryQuerySchema))
    query: z.output<typeof securitySummaryQuerySchema>,
  ): Promise<SecuritySummary> {
    return this.alerts.summary(workspace, query.days);
  }

  @Get('rules')
  @RequireWorkspacePermission('audit:read')
  @AllowArchivedWorkspace()
  rules(@CurrentWorkspace() workspace: AuthorizedWorkspace): Promise<DetectionRuleList> {
    return this.alerts.rules(workspace);
  }

  @Put('rules/:ruleKey')
  @RequireWorkspacePermission('audit:read')
  updateRule(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @Param('ruleKey') ruleKey: string,
    @Body(new ZodValidationPipe(updateDetectionRuleInputSchema))
    body: z.output<typeof updateDetectionRuleInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<DetectionRuleList> {
    return this.alerts.updateRule(workspace, principal, ruleKey, body, requestIdOf(request));
  }
}
