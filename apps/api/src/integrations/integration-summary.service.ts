import { Injectable } from '@nestjs/common';
import { createRepositories, type Repositories } from '@envvault/database';
import {
  INTEGRATION_PROVIDER_KEYS,
  INTEGRATION_PROVIDERS,
  type IntegrationConnectionSummary,
  type IntegrationProviderKey,
  type IntegrationSummary,
} from '@envvault/shared';
import { DatabaseService } from '../database/database.service.js';
import type { ProjectCaller } from '../intelligence/environment-access.service.js';
import { configOf, IntegrationsService } from './integrations.service.js';
import { targetLabel } from './sync-gates.js';

/** Everything the integrations dashboard shows, from real records only. */
@Injectable()
export class IntegrationSummaryService {
  constructor(
    private readonly database: DatabaseService,
    private readonly integrations: IntegrationsService,
  ) {}

  private get repos(): Repositories {
    return createRepositories(this.database.client);
  }

  async summary(caller: ProjectCaller): Promise<IntegrationSummary> {
    const scope = caller.project.scope;
    const repos = this.repos;
    const rows = (await repos.integrations.listConnections(scope)).filter((c) => !c.disconnectedAt);
    const connections: IntegrationConnectionSummary[] = await Promise.all(
      rows.map(async (c) => {
        const [mappings, stats, pendingApprovals, rules] = await Promise.all([
          repos.integrations.listMappings(scope, c.id),
          repos.syncJobs.connectionStats(scope, c.id),
          repos.integrationApprovals.countPending(scope, c.id),
          repos.automationRules.countForConnection(c.id),
        ]);
        return {
          id: c.id,
          provider: 'vercel' as const,
          name: c.name,
          status: c.status,
          health: this.integrations.present(c).health,
          linkedProject: configOf(c).project?.name ?? null,
          mappings: mappings
            .filter((m) => !m.environment.deletedAt)
            .map((m) => ({
              id: m.id,
              environment: {
                id: m.environment.id,
                name: m.environment.name,
                isProtected: m.environment.isProtected,
              },
              target: targetLabel(m),
              lastSyncedAt: m.lastSyncedAt?.toISOString() ?? null,
            })),
          lastSuccessfulSyncAt: stats.lastSuccessfulSyncAt?.toISOString() ?? null,
          lastFailedSyncAt: stats.lastFailedSyncAt?.toISOString() ?? null,
          pendingJobs: stats.pendingJobs,
          pendingApprovals,
          rules,
        };
      }),
    );
    const since = new Date(Date.now() - 86_400_000);
    const [totals, pendingApprovals, enabledRules, bindings] = await Promise.all([
      repos.syncJobs.projectTotals(scope, since),
      repos.integrationApprovals.countPending(scope),
      repos.automationRules.countEnabled(scope),
      caller.project.permissions.has('service_identity:read')
        ? repos.oidcTrust.list(scope, { includeRevoked: false }).then((b) => b.length)
        : Promise.resolve(null),
    ]);
    const configured: Record<IntegrationProviderKey, number | null> = {
      vercel: connections.length,
      github_actions: bindings,
      // Runtime clients authenticate as machines; EnvVault cannot see or count them.
      docker: null,
      cloud_runtime: null,
    };
    return {
      providers: INTEGRATION_PROVIDER_KEYS.map((key) => {
        const { label, connectionKind, capabilities } = INTEGRATION_PROVIDERS[key];
        return { key, label, connectionKind, capabilities, configured: configured[key] };
      }),
      connections,
      totals: { ...totals, pendingApprovals, enabledRules },
    };
  }
}
