import { Module } from '@nestjs/common';
import { EnvironmentAccessService } from '../intelligence/environment-access.service.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { SecretsModule } from '../secrets/secrets.module.js';
import { AutomationService } from './automation.service.js';
import { IntegrationApprovalsService } from './integration-approvals.service.js';
import { IntegrationHealthService } from './integration-health.service.js';
import { IntegrationOperationsController } from './integration-operations.controller.js';
import { IntegrationSummaryService } from './integration-summary.service.js';
import { IntegrationSyncService } from './integration-sync.service.js';
import { IntegrationWorkerService } from './integration-worker.service.js';
import { IntegrationsController } from './integrations.controller.js';
import { IntegrationsService, vercelClientFactoryProvider } from './integrations.service.js';
import { SyncEngine } from './sync-engine.service.js';
import { SyncPlanner } from './sync-planner.service.js';
import { SyncSignal } from './sync-signal.service.js';
import { WorkspaceDriftController } from './workspace-drift.controller.js';
import { WorkspaceDriftService } from './workspace-drift.service.js';

/** Deployment integrations (Vercel). Credentials and values use the global encryption and the secret vault. */
@Module({
  imports: [SecretsModule, NotificationsModule],
  // Operations first: its fixed paths must match before `:integrationId` routes do.
  controllers: [IntegrationOperationsController, IntegrationsController, WorkspaceDriftController],
  providers: [
    IntegrationsService,
    IntegrationSyncService,
    IntegrationHealthService,
    IntegrationApprovalsService,
    IntegrationSummaryService,
    AutomationService,
    SyncEngine,
    SyncPlanner,
    SyncSignal,
    IntegrationWorkerService,
    EnvironmentAccessService,
    WorkspaceDriftService,
    vercelClientFactoryProvider,
  ],
  exports: [IntegrationWorkerService, SyncEngine, AutomationService, IntegrationSyncService],
})
export class IntegrationsModule {}
