import { Injectable } from '@nestjs/common';
import { createRepositories } from '@envvault/database';
import type { WorkspaceDrift } from '@envvault/shared';
import type { AuthorizedWorkspace } from '../auth/principal.js';
import { loadVisibleEnvironments } from '../collaboration/access.js';
import { DatabaseService } from '../database/database.service.js';

const DRIFTED = new Set(['DRIFTED', 'TARGET_MISSING']);

/**
 * Mappings across a workspace whose last drift check found differences, for
 * the overview. It reads what earlier checks stored and never calls a provider.
 * A mapping is listed only where the project route would show it: the caller
 * reads the environment and holds `integration:read` on its project.
 */
@Injectable()
export class WorkspaceDriftService {
  constructor(private readonly database: DatabaseService) {}

  async drift(workspace: AuthorizedWorkspace): Promise<WorkspaceDrift> {
    const repos = createRepositories(this.database.client);
    const visible = await loadVisibleEnvironments(repos, workspace.membership);
    const readable = [...visible.values()].filter((e) =>
      e.projectPermissions.has('integration:read'),
    );
    const rows = await repos.integrations.driftSummaries(
      workspace.scope.workspaceId,
      readable.map((e) => e.environmentId),
    );
    const items = rows.flatMap((row) => {
      const environment = visible.get(row.environmentId);
      const summary = row.driftSummary as Record<string, unknown>;
      const status = summary.status;
      if (!environment || !row.lastDriftCheckedAt) return [];
      if (typeof status !== 'string' || !DRIFTED.has(status)) return [];
      const differences = Object.entries(summary).reduce(
        (sum, [kind, count]) =>
          kind !== 'status' && kind !== 'NO_DRIFT_DETECTED' && typeof count === 'number'
            ? sum + count
            : sum,
        0,
      );
      return [
        {
          mappingId: row.id,
          integrationId: row.integrationConnection.id,
          integrationName: row.integrationConnection.name,
          projectId: environment.projectId,
          projectName: environment.projectName,
          environmentId: environment.environmentId,
          environmentName: environment.name,
          isProtected: environment.isProtected,
          status: status as 'DRIFTED' | 'TARGET_MISSING',
          differences,
          checkedAt: row.lastDriftCheckedAt.toISOString(),
        },
      ];
    });
    return { items, checked: rows.length };
  }
}
