import type { MappingRecord, Repositories, SyncJobDetail } from '@envvault/database';
import type { AuthorizedEnvironment } from '../auth/principal.js';
import {
  isProductionTarget,
  policyHash,
  policyIsActive,
  requiredApprovals,
  targetLabel,
} from './sync-gates.js';
import type { PlannedItem } from './sync-plan.js';

const MAX_KEYS = 100;

/** What a reviewer sees: names and counts, which is all an approval may ever hold. */
export function approvalSummary(items: PlannedItem[]): Record<string, unknown> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[item.action] = (counts[item.action] ?? 0) + 1;
  const changing = items.filter((i) => i.action !== 'unchanged').map((i) => i.key);
  return {
    counts,
    keys: changing.slice(0, MAX_KEYS),
    truncated: changing.length > MAX_KEYS,
  };
}

export function ruleCoversTarget(
  rule: {
    id: string;
    integrationConnectionId: string;
    mappingId: string | null;
    trigger: Parameters<typeof policyHash>[0]['trigger'];
    intervalMinutes: number | null;
  },
  mapping: MappingRecord,
): string {
  return policyHash({
    ruleId: rule.id,
    integrationConnectionId: rule.integrationConnectionId,
    mappingId: mapping.id,
    environmentId: mapping.environment.id,
    target: targetLabel(mapping),
    trigger: rule.trigger,
    intervalMinutes: rule.intervalMinutes,
  });
}

/** Reviewers this job needs now, reading the environment and any rule policy as stored. */
export async function gateFor(
  repos: Repositories,
  job: Pick<SyncJobDetail, 'ruleId'>,
  mapping: MappingRecord,
  environment: AuthorizedEnvironment,
  now: Date,
): Promise<number> {
  const stored = await repos.environments.getDetail(environment.scope);
  let policyActive = false;
  if (job.ruleId) {
    const rule = await repos.automationRules.byId(job.ruleId);
    if (rule) policyActive = policyIsActive(rule, ruleCoversTarget(rule, mapping), now);
  }
  return requiredApprovals({
    automated: job.ruleId !== null,
    isProtected: environment.isProtected,
    configuredApprovals: stored?.requiredApprovals ?? 0,
    production: isProductionTarget(mapping),
    policyActive,
  });
}
