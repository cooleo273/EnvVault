import type { DriftKind, DriftReport } from '@envvault/shared';
import type { ManagedVariableRecord } from '@envvault/database';
import type { Plan, PlannedItem } from './sync-plan.js';

/** Why equality is never claimed for Vercel; shown with every report. */
export const VERCEL_DRIFT_LIMITATIONS = [
  'Vercel never returns values to EnvVault, so a value is not compared with the one EnvVault wrote.',
  'A change is detected from the time Vercel last updated the variable. No drift detected means the metadata agrees, not that the value was verified.',
];

function kindOf(item: PlannedItem, managed: Set<string>): DriftKind {
  switch (item.action) {
    case 'unchanged':
      return 'NO_DRIFT_DETECTED';
    case 'update':
      return 'STALE_VERSION';
    case 'create':
      return managed.has(item.key) ? 'MISSING_MANAGED' : 'NOT_SYNCED';
    case 'remove':
      return item.providerVariableId ? 'ORPHANED_MANAGED' : 'MISSING_MANAGED';
    default:
      if (item.conflict === 'changed_externally') return 'CHANGED_EXTERNALLY';
      return item.conflict === 'shared_target' ? 'MAPPING_DISCREPANCY' : 'UNMANAGED_CONFLICT';
  }
}

/** What differs between EnvVault and the provider, from the same comparison a sync uses. */
export function driftReport(input: {
  mappingId: string;
  plan: Plan;
  managed: ManagedVariableRecord[];
  lastSuccessfulSyncAt: Date | null;
  now: Date;
}): DriftReport {
  const managed = new Set(input.managed.map((m) => m.key));
  const counts: DriftReport['counts'] = {};
  const items = input.plan.items.map((item) => {
    const kind = kindOf(item, managed);
    counts[kind] = (counts[kind] ?? 0) + 1;
    return {
      key: item.key,
      kind,
      // Only a variable present on both sides has a value that could be compared.
      verification:
        item.providerVariableId !== null
          ? ('VALUE_NOT_VERIFIABLE' as const)
          : ('NOT_APPLICABLE' as const),
      plannedAction: item.action,
    };
  });
  const drifted = items.some((i) => i.kind !== 'NO_DRIFT_DETECTED');
  return {
    mappingId: input.mappingId,
    checkedAt: input.now.toISOString(),
    status: drifted ? 'DRIFTED' : 'NO_DRIFT_DETECTED',
    items,
    counts,
    unrelated: input.plan.unrelated,
    planHash: input.plan.hash,
    lastSuccessfulSyncAt: input.lastSuccessfulSyncAt?.toISOString() ?? null,
    limitations: VERCEL_DRIFT_LIMITATIONS,
  };
}

export function missingTargetReport(mappingId: string, now: Date): DriftReport {
  return {
    mappingId,
    checkedAt: now.toISOString(),
    status: 'TARGET_MISSING',
    items: [],
    counts: {},
    unrelated: 0,
    planHash: null,
    lastSuccessfulSyncAt: null,
    limitations: VERCEL_DRIFT_LIMITATIONS,
  };
}
