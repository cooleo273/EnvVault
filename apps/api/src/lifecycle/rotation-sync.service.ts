import { Injectable } from '@nestjs/common';
import { createRepositories, type Repositories } from '@envvault/database';
import type { RotationTarget, RotationTargetResult } from '@envvault/shared';
import type { AuthorizedEnvironment } from '../auth/principal.js';
import { ApiException } from '../common/api-exception.js';
import { DatabaseService } from '../database/database.service.js';
import { IntegrationSyncService } from '../integrations/integration-sync.service.js';
import { isProductionTarget, requiredApprovals, targetLabel } from '../integrations/sync-gates.js';
import type { ProjectCaller } from '../intelligence/environment-access.service.js';

/**
 * Carries a rotated value to deployment targets by queueing ordinary
 * synchronisation jobs. It adds no second path to a provider: every job goes
 * through IntegrationSyncService as the person behind the rotation, so the
 * export permissions, the approval gates and the per destination checks of
 * Phase 5B and 5C all apply unchanged.
 *
 * A job synchronises its mapping, not one variable: it copies whatever in the
 * environment differs from the target at that moment.
 */
@Injectable()
export class RotationSync {
  constructor(
    private readonly database: DatabaseService,
    private readonly sync: IntegrationSyncService,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  /** The targets as the caller may use them. Only mappings of this environment are described. */
  async describe(
    caller: ProjectCaller,
    environment: AuthorizedEnvironment,
    mappingIds: string[],
  ): Promise<RotationTarget[]> {
    const mappings = await this.repos.lifecycle.mappings(caller.project.scope, mappingIds);
    const authorized =
      environment.permissions.has('secret:read') && environment.permissions.has('secret:export');
    return mappings
      .filter((m) => m.environmentId === environment.scope.environmentId)
      .map((m) => ({
        mappingId: m.id,
        connectionId: m.integrationConnectionId,
        connectionName: m.integrationConnection.name,
        provider: m.integrationConnection.provider,
        target: targetLabel(m),
        authorized,
        needsApproval:
          requiredApprovals({
            automated: false,
            isProtected: environment.isProtected,
            configuredApprovals: environment.requiredApprovals,
            production: isProductionTarget(m),
            policyActive: false,
          }) > 0,
      }));
  }

  /**
   * Queues one synchronisation. A refusal (missing export permission, a plan
   * that cannot be computed, a busy mapping) becomes the target's result; it
   * never fails the rotation, whose value is already stored.
   */
  async start(
    caller: ProjectCaller,
    target: Pick<RotationTarget, 'mappingId' | 'connectionId' | 'target'>,
    rotationId: string,
  ): Promise<RotationTargetResult> {
    const base = {
      mappingId: target.mappingId,
      target: target.target,
      adoption: 'NOT_VERIFIABLE' as const,
    };
    try {
      const plan = await this.sync.preview(caller, target.connectionId, target.mappingId);
      const job = await this.sync.createJob(
        caller,
        target.connectionId,
        target.mappingId,
        {
          planHash: plan.planHash,
          overwrite: false,
          removeManaged: false,
          // The targets were listed and confirmed when the rotation was requested or approved.
          confirmProtected: true,
          confirmProduction: true,
          reason: 'Credential rotation',
          reconcile: false,
        },
        `rotation:${rotationId}:${target.mappingId}`,
      );
      return {
        ...base,
        jobId: job.id,
        status: job.status === 'AWAITING_APPROVAL' ? 'AWAITING_APPROVAL' : 'PENDING',
        errorCode: null,
      };
    } catch (error) {
      return {
        ...base,
        jobId: null,
        status: 'REFUSED',
        errorCode: error instanceof ApiException ? error.code : 'SYNC_FAILED',
      };
    }
  }

  /** Where a queued synchronisation stands now. */
  async refresh(result: RotationTargetResult): Promise<RotationTargetResult> {
    if (!result.jobId || (result.status !== 'PENDING' && result.status !== 'AWAITING_APPROVAL')) {
      return result;
    }
    const job = await this.repos.syncJobs.byId(result.jobId);
    if (!job) return { ...result, status: 'FAILED', errorCode: 'SYNC_JOB_MISSING' };
    switch (job.status) {
      case 'SUCCEEDED':
        // The provider accepted the write. Whether running deployments read it is not known here.
        return { ...result, status: 'SYNCED', errorCode: null };
      case 'AWAITING_APPROVAL':
        return { ...result, status: 'AWAITING_APPROVAL' };
      case 'QUEUED':
      case 'RUNNING':
      case 'RETRY_SCHEDULED':
        return { ...result, status: 'PENDING' };
      default:
        return { ...result, status: 'FAILED', errorCode: job.errorCode ?? job.status };
    }
  }
}
