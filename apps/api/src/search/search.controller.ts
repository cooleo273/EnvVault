import { Controller, Get, Query, UseInterceptors } from '@nestjs/common';
import { type WorkspaceSearch, workspaceSearchQuerySchema } from '@envvault/shared';
import type { z } from 'zod';
import {
  AllowArchivedWorkspace,
  CurrentPrincipal,
  CurrentWorkspace,
  RequireWorkspacePermission,
} from '../auth/auth.decorators.js';
import type { AuthorizedWorkspace, Principal } from '../auth/principal.js';
import { NoStoreInterceptor } from '../common/no-store.interceptor.js';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe.js';
import { SearchService } from './search.service.js';

/** Names only. What each kind of hit may contain is fixed by the strict schemas in shared. */
@Controller({ path: 'workspaces/:workspaceId/search', version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class SearchController {
  constructor(private readonly searches: SearchService) {}

  @Get()
  @RequireWorkspacePermission('workspace:read')
  @AllowArchivedWorkspace()
  search(
    @CurrentWorkspace() workspace: AuthorizedWorkspace,
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodValidationPipe(workspaceSearchQuerySchema))
    query: z.output<typeof workspaceSearchQuerySchema>,
  ): Promise<WorkspaceSearch> {
    return this.searches.search(workspace, principal, query);
  }
}
