import type { SecretChangeItemInput } from '@envvault/shared';

export interface ChangeProposal {
  item: SecretChangeItemInput;
  /** Suggested request title, e.g. "Update DATABASE_URL". */
  title: string;
  /** One line saying what would happen. Never contains a value. */
  summary: string;
}

export type ProposalResult =
  { ok: true; proposal: ChangeProposal } | { ok: false; message: string };

interface VariableRef {
  id: string;
  key: string;
  revision: number;
}

/** A validated "add variable" input as one CREATE item. A request cannot create a variable without a value. */
export function proposalForCreate(input: Record<string, unknown>): ProposalResult {
  const key = String(input.key);
  if (typeof input.value !== 'string') {
    return {
      ok: false,
      message: 'A change request needs a value. Turn off "No value yet" and enter one.',
    };
  }
  return {
    ok: true,
    proposal: {
      item: { operation: 'CREATE', ...input } as SecretChangeItemInput,
      title: `Add ${key}`,
      summary: `Add ${key}`,
    },
  };
}

/**
 * A validated "edit variable" input as one item: UPDATE for a new value,
 * METADATA for everything else. One request names a variable once, so a value
 * and details cannot travel together.
 */
export function proposalForUpdate(
  secret: VariableRef,
  input: Record<string, unknown>,
): ProposalResult {
  const { expectedRevision: _revision, changeReason, value, ...patch } = input;
  const hasPatch = Object.values(patch).some((v) => v !== undefined);
  const target = { secretId: secret.id, expectedRevision: secret.revision };
  if (typeof value === 'string') {
    if (hasPatch) {
      return {
        ok: false,
        message:
          'A change request carries either a new value or new details for a variable. Propose them one at a time.',
      };
    }
    return {
      ok: true,
      proposal: {
        item: {
          operation: 'UPDATE',
          ...target,
          value,
          ...(typeof changeReason === 'string' && changeReason ? { changeReason } : {}),
        },
        title: `Update ${secret.key}`,
        summary: `Replace the value of ${secret.key}`,
      },
    };
  }
  if (!hasPatch) return { ok: false, message: 'Nothing has changed.' };
  return {
    ok: true,
    proposal: {
      item: { operation: 'METADATA', ...target, patch },
      title: `Edit ${secret.key}`,
      summary: `Change the details of ${secret.key}`,
    },
  };
}

export function proposalForDelete(secret: VariableRef): ChangeProposal {
  return {
    item: { operation: 'DELETE', secretId: secret.id, expectedRevision: secret.revision },
    title: `Delete ${secret.key}`,
    summary: `Delete ${secret.key}`,
  };
}

export function proposalForRestore(secret: Pick<VariableRef, 'id' | 'key'>): ChangeProposal {
  return {
    item: { operation: 'RESTORE', secretId: secret.id },
    title: `Restore ${secret.key}`,
    summary: `Restore ${secret.key}`,
  };
}
