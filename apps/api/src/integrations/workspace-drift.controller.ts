import { Controller, Get, UseInterceptors } from '@nestjs/common';
import type { WorkspaceDrift } from '@envvault/shared';
import {
  AllowArchivedWorkspace,
  CurrentWorkspace,
  RequireWorkspacePermission,
} from '../auth/auth.decorators.js';
import type { AuthorizedWorkspace } from '../auth/principal.js';
import { NoStoreInterceptor } from '../common/no-store.interceptor.js';
import { WorkspaceDriftService } from './workspace-drift.service.js';

@Controller({ path: 'workspaces/:workspaceId/drift', version: '1' })
@UseInterceptors(NoStoreInterceptor)
export class WorkspaceDriftController {
  constructor(private readonly drifts: WorkspaceDriftService) {}

  @Get()
  @RequireWorkspacePermission('workspace:read')
  @AllowArchivedWorkspace()
  drift(@CurrentWorkspace() workspace: AuthorizedWorkspace): Promise<WorkspaceDrift> {
    return this.drifts.drift(workspace);
  }
}
