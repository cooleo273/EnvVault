import { createHash } from 'node:crypto';
import type { AutomationTrigger } from '@envvault/shared';

/** The parts of a mapping that decide how sensitive its target is. */
export interface TargetFacts {
  target: 'DEVELOPMENT' | 'PREVIEW' | 'PRODUCTION' | 'CUSTOM';
  gitBranch: string | null;
  customEnvironmentSlug: string | null;
}

/** A custom environment can be of type production too; treat it like Production. */
export function isProductionTarget(m: TargetFacts): boolean {
  return m.target === 'PRODUCTION' || m.customEnvironmentSlug === 'production';
}

export function targetLabel(m: TargetFacts): string {
  if (m.target === 'CUSTOM') return `Custom: ${m.customEnvironmentSlug ?? 'unknown'}`;
  const name = m.target.charAt(0) + m.target.slice(1).toLowerCase();
  return m.gitBranch ? `${name} (${m.gitBranch})` : name;
}

export interface GateInput {
  automated: boolean;
  isProtected: boolean;
  /** The environment's configured reviewer count. */
  configuredApprovals: number;
  production: boolean;
  /** A valid automation policy covers this rule. */
  policyActive: boolean;
}

/**
 * Sensitive targets always need independent review. Only automation covered
 * by an approved policy can substitute that policy for a review of each run.
 */
export function requiredApprovals(input: GateInput): number {
  if (!input.isProtected && !input.production) return 0;
  if (input.automated && input.policyActive) return 0;
  return Math.max(1, input.configuredApprovals);
}

export interface PolicyFacts {
  ruleId: string;
  integrationConnectionId: string;
  mappingId: string | null;
  environmentId: string | null;
  target: string | null;
  trigger: AutomationTrigger;
  intervalMinutes: number | null;
}

/** Everything a policy approves. A change to any of it means a different policy. */
export function policyHash(facts: PolicyFacts): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        facts.ruleId,
        facts.integrationConnectionId,
        facts.mappingId,
        facts.environmentId,
        facts.target,
        facts.trigger,
        facts.intervalMinutes,
      ]),
    )
    .digest('hex');
}

export function policyIsActive(
  rule: { policyHash: string | null; policyExpiresAt: Date | null },
  expectedHash: string,
  now: Date,
): boolean {
  return (
    rule.policyHash === expectedHash &&
    rule.policyExpiresAt !== null &&
    rule.policyExpiresAt.getTime() > now.getTime()
  );
}
