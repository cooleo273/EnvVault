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
  type CreatedSecretShare,
  createSecretShareInputSchema,
  listSecretSharesQuerySchema,
  type ReceivedShareList,
  type RetrievedShare,
  type SecretShareDetail,
  type SecretShareList,
  type ShareLinkStatus,
  type ShareRecipientOptions,
  shareTokenInputSchema,
} from '@envvault/shared';
import type { z } from 'zod';
import {
  Authenticated,
  CurrentEnvironment,
  CurrentPrincipal,
  CurrentProject,
  CurrentWorkspace,
  Public,
  RequireEnvironmentPermission,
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
import { SensitiveRateLimit } from '../common/sensitive-rate-limit.js';
import { UuidParam } from '../common/uuid-param.js';
import { callerOf } from './change-requests.controller.js';
import { SecretSharesService, type ShareVisitor } from './secret-shares.service.js';

const ENVIRONMENT = 'workspaces/:workspaceId/projects/:projectId/environments/:environmentId';

function visitorOf(request: AuthenticatedRequest, userId: string | null): ShareVisitor {
  const agent = request.headers['user-agent'];
  return {
    userId,
    ipAddress: typeof request.ip === 'string' ? request.ip.slice(0, 64) : null,
    userAgent: typeof agent === 'string' ? agent.slice(0, 255) : null,
    requestId: requestIdOf(request),
  };
}

/**
 * Creating and managing shares inside an environment. The guard asks for
 * `secret:list` (the caller can see the variable at all); creating also takes
 * `secret:read` and `secret:share`, checked and audited by the service.
 */
@Controller({ path: ENVIRONMENT, version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class EnvironmentSecretSharesController {
  constructor(private readonly shares: SecretSharesService) {}

  private ctx(
    principal: Principal,
    environment: AuthorizedEnvironment,
    request: AuthenticatedRequest,
  ) {
    return { principal, environment, requestId: requestIdOf(request) };
  }

  /** Never idempotent by key: the response carries the link token, which must not be stored. */
  @Post('secrets/:secretId/shares')
  @RequireEnvironmentPermission('secret:list')
  create(
    @CurrentPrincipal() principal: Principal,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('secretId') secretId: string,
    @Body(new ZodValidationPipe(createSecretShareInputSchema))
    body: z.output<typeof createSecretShareInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<CreatedSecretShare> {
    return this.shares.create(this.ctx(principal, environment, request), secretId, body);
  }

  @Get('shares')
  @RequireEnvironmentPermission('secret:list')
  list(
    @CurrentPrincipal() principal: Principal,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @Query(new ZodValidationPipe(listSecretSharesQuerySchema))
    query: z.output<typeof listSecretSharesQuerySchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<SecretShareList> {
    return this.shares.list(this.ctx(principal, environment, request), query);
  }

  @Get('shares/recipients')
  @RequireEnvironmentPermission('secret:share')
  recipients(
    @CurrentPrincipal() principal: Principal,
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentProject() project: AuthorizedProject,
    @Req() request: AuthenticatedRequest,
  ): Promise<ShareRecipientOptions> {
    return this.shares.recipients(callerOf(principal, workspace, project, request));
  }

  @Get('shares/:shareId')
  @RequireEnvironmentPermission('secret:list')
  get(
    @CurrentPrincipal() principal: Principal,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('shareId') shareId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<SecretShareDetail> {
    return this.shares.get(this.ctx(principal, environment, request), shareId);
  }

  @Delete('shares/:shareId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireEnvironmentPermission('secret:list')
  revoke(
    @CurrentPrincipal() principal: Principal,
    @CurrentEnvironment() environment: AuthorizedEnvironment,
    @UuidParam('shareId') shareId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<void> {
    return this.shares.revoke(this.ctx(principal, environment, request), shareId);
  }
}

/** A named recipient's own shares. Everything derives from the verified principal. */
@Controller({ path: 'shares', version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class ReceivedSharesController {
  constructor(private readonly shares: SecretSharesService) {}

  @Get('received')
  @Authenticated()
  received(@CurrentPrincipal() principal: Principal): Promise<ReceivedShareList> {
    return this.shares.received(principal.userId);
  }

  @Post(':shareId/retrieve')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  retrieve(
    @CurrentPrincipal() principal: Principal,
    @UuidParam('shareId') shareId: string,
    @Req() request: AuthenticatedRequest,
  ): Promise<RetrievedShare> {
    return this.shares.retrieveAsRecipient(shareId, visitorOf(request, principal.userId));
  }
}

/**
 * Opening a link. The token travels in the request body, never in a URL, so
 * it reaches no access log; every route is counted by the strict per client
 * limit, and a token that does not open anything gets one answer whatever
 * the reason.
 */
@Controller({ path: 'share-links', version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class ShareLinksController {
  constructor(private readonly shares: SecretSharesService) {}

  @Post('inspect')
  @HttpCode(HttpStatus.OK)
  @Public()
  @SensitiveRateLimit()
  inspect(
    @Body(new ZodValidationPipe(shareTokenInputSchema))
    body: z.output<typeof shareTokenInputSchema>,
  ): Promise<ShareLinkStatus> {
    return this.shares.inspect(body.token);
  }

  @Post('retrieve')
  @HttpCode(HttpStatus.OK)
  @Public()
  @SensitiveRateLimit()
  retrieve(
    @Body(new ZodValidationPipe(shareTokenInputSchema))
    body: z.output<typeof shareTokenInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<RetrievedShare> {
    return this.shares.retrieveByLink(body.token, visitorOf(request, null));
  }

  /** For links that ask for a signed in member of the workspace. */
  @Post('retrieve-authenticated')
  @HttpCode(HttpStatus.OK)
  @Authenticated()
  @SensitiveRateLimit()
  retrieveAuthenticated(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodValidationPipe(shareTokenInputSchema))
    body: z.output<typeof shareTokenInputSchema>,
    @Req() request: AuthenticatedRequest,
  ): Promise<RetrievedShare> {
    return this.shares.retrieveByLink(body.token, visitorOf(request, principal.userId));
  }
}
