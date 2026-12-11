import { Module } from '@nestjs/common';
import { IntelligenceModule } from '../intelligence/intelligence.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { SecretsModule } from '../secrets/secrets.module.js';
import { ApprovalInboxService } from './approval-inbox.service.js';
import { ChangeRequestExecutor } from './change-request-executor.service.js';
import {
  ApprovalInboxController,
  ChangeRequestsController,
  EnvironmentChangeRequestsController,
} from './change-requests.controller.js';
import { ChangeRequestsService } from './change-requests.service.js';
import { CollaborationWorkerService } from './collaboration-worker.service.js';
import { CommentsService } from './comments.service.js';
import {
  EnvironmentSecretSharesController,
  ReceivedSharesController,
  ShareLinksController,
} from './secret-shares.controller.js';
import { SecretSharesService } from './secret-shares.service.js';
import {
  EnvironmentTemporaryAccessController,
  TemporaryAccessController,
} from './temporary-access.controller.js';
import { TemporaryAccessService } from './temporary-access.service.js';
import { WorkspaceChangeRequestsController } from './workspace-requests.controller.js';

/**
 * Change requests and their reviews, discussion, temporary access and secret
 * sharing. Everything here sits on the existing vault, authorization, snapshot
 * and notification services; it adds no second way to write a secret.
 */
@Module({
  imports: [SecretsModule, IntelligenceModule, NotificationsModule],
  controllers: [
    EnvironmentChangeRequestsController,
    ChangeRequestsController,
    ApprovalInboxController,
    WorkspaceChangeRequestsController,
    EnvironmentTemporaryAccessController,
    TemporaryAccessController,
    EnvironmentSecretSharesController,
    ReceivedSharesController,
    ShareLinksController,
  ],
  providers: [
    ChangeRequestsService,
    ChangeRequestExecutor,
    CommentsService,
    ApprovalInboxService,
    TemporaryAccessService,
    SecretSharesService,
    CollaborationWorkerService,
  ],
  exports: [CollaborationWorkerService, ChangeRequestsService],
})
export class CollaborationModule {}
