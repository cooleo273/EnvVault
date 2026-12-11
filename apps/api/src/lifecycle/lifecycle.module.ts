import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../integrations/integrations.module.js';
import { IntelligenceModule } from '../intelligence/intelligence.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { SecretsModule } from '../secrets/secrets.module.js';
import { LifecycleMonitor } from './lifecycle-monitor.service.js';
import { LifecycleWorkerService } from './lifecycle-worker.service.js';
import {
  EnvironmentLifecycleController,
  SecurityMonitoringController,
  WorkspaceLifecycleController,
} from './lifecycle.controller.js';
import { LifecycleService } from './lifecycle.service.js';
import { RotationProviders } from './providers/registry.js';
import { RotationEngine } from './rotation-engine.service.js';
import { RotationSync } from './rotation-sync.service.js';
import { RotationService } from './rotation.service.js';
import { SecurityAlertsService } from './security-alerts.service.js';

/**
 * Credential lifecycle, rotation and security monitoring. Built on what is
 * already there: the vault writes versions, the integration engine carries
 * values to deployment targets, change requests carry approvals, and
 * notifications deliver alerts. It adds no second cipher, queue runner for
 * provider writes, or path to a secret value.
 */
@Module({
  imports: [SecretsModule, IntelligenceModule, NotificationsModule, IntegrationsModule],
  controllers: [
    EnvironmentLifecycleController,
    WorkspaceLifecycleController,
    SecurityMonitoringController,
  ],
  providers: [
    RotationProviders,
    LifecycleService,
    RotationService,
    RotationEngine,
    RotationSync,
    SecurityAlertsService,
    LifecycleMonitor,
    LifecycleWorkerService,
  ],
  exports: [LifecycleWorkerService, RotationEngine, RotationProviders, LifecycleMonitor],
})
export class LifecycleModule {}
