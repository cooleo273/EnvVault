import { HttpStatus, Injectable } from '@nestjs/common';
import {
  createRepositories,
  type EnvironmentScope,
  type IntegrationConnectionRecord,
  type MappingRecord,
} from '@envvault/database';
import { INTEGRATION_LIMITS } from '@envvault/shared';
import { ApiException } from '../common/api-exception.js';
import { DatabaseService } from '../database/database.service.js';
import { IntegrationsService } from './integrations.service.js';
import { type Plan, planSync } from './sync-plan.js';
import type { VercelClient } from './vercel-client.js';

export interface PlannedSync {
  project: { id: string; name: string };
  plan: Plan;
}

/**
 * Compares an environment with its provider target. Previews, queued runs and
 * drift reports all go through here so they can never disagree. Provider
 * failures are left to the caller: a request reports them, a worker retries.
 */
@Injectable()
export class SyncPlanner {
  constructor(
    private readonly database: DatabaseService,
    private readonly integrations: IntegrationsService,
  ) {}

  async plan(
    scope: EnvironmentScope,
    connection: IntegrationConnectionRecord,
    mapping: MappingRecord,
    client: VercelClient,
  ): Promise<PlannedSync> {
    const project = this.integrations.linkedProject(connection);
    const repos = createRepositories(this.database.client);
    const source = (
      await repos.secretBulk.variables(scope, INTEGRATION_LIMITS.maxSyncVariables)
    ).filter((v) => !v.deleted && v.currentVersionId !== null);
    if (source.length > INTEGRATION_LIMITS.maxSyncVariables) {
      throw new ApiException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'VALIDATION_FAILED',
        `An environment can synchronise at most ${String(INTEGRATION_LIMITS.maxSyncVariables)} variables`,
      );
    }
    const provider = await client.variables(project.id);
    const managed = await repos.integrations.managedVariables(mapping.id);
    return {
      project,
      plan: planSync(
        {
          target: mapping.target,
          gitBranch: mapping.gitBranch,
          customEnvironmentId: mapping.customEnvironmentId,
        },
        source.map((v) => ({
          secretId: v.id,
          key: v.key,
          versionId: v.currentVersionId,
          type: v.type,
        })),
        provider,
        managed,
      ),
    };
  }
}
