import { createHash } from 'node:crypto';
import type {
  ChangeRequestKind,
  SecretChangeOperation,
  WorkspaceRequestKind,
} from '@envvault/shared';
import { canonicalJson } from '../audit/audit-seal.js';

/** What of one item an approval is bound to. Ciphertext stands in for the value. */
export interface DigestItem {
  id: string;
  operation: SecretChangeOperation;
  secretId: string | null;
  secretKey: string;
  secretType: string | null;
  description: string | null;
  expectedRevision: number | null;
  targetVersionId: string | null;
  metadata: unknown;
  changeReason: string | null;
  encrypted: { ciphertext: Uint8Array; iv: Uint8Array; authTag: Uint8Array } | null;
}

function encryptedDigest(encrypted: NonNullable<DigestItem['encrypted']>): string {
  return createHash('sha256')
    .update(encrypted.iv)
    .update(encrypted.authTag)
    .update(encrypted.ciphertext)
    .digest('hex');
}

/**
 * The digest reviewers approve and the executor verifies. It covers every
 * field that decides what applying does, and the encrypted form of each
 * proposed value, so a swapped ciphertext invalidates the approvals without
 * the digest ever depending on plaintext.
 */
export function proposalDigest(
  input: { items: readonly DigestItem[]; payload: unknown } & (
    | { kind: ChangeRequestKind; environmentId: string }
    // A request about the workspace itself is bound to the workspace instead.
    | { kind: WorkspaceRequestKind; scopeId: string }
  ),
): string {
  const items = [...input.items]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((item) => ({
      id: item.id,
      operation: item.operation,
      secretId: item.secretId,
      secretKey: item.secretKey,
      secretType: item.secretType,
      description: item.description,
      expectedRevision: item.expectedRevision,
      targetVersionId: item.targetVersionId,
      metadata: item.metadata ?? null,
      changeReason: item.changeReason,
      value: item.encrypted ? encryptedDigest(item.encrypted) : null,
    }));
  return createHash('sha256')
    .update(
      canonicalJson({
        v: 1,
        kind: input.kind,
        ...('environmentId' in input
          ? { environmentId: input.environmentId.toLowerCase() }
          : { workspaceId: input.scopeId.toLowerCase() }),
        items,
        payload: input.payload,
      }),
    )
    .digest('hex');
}

const SUMMARY_KEYS = 20;

/** Counts per operation and the first affected names, for lists and notifications. */
export function proposalSummary(entries: readonly { operation: string; key: string }[]): {
  counts: Record<string, number>;
  keys: string[];
  truncated: boolean;
} {
  const counts: Record<string, number> = {};
  for (const entry of entries) counts[entry.operation] = (counts[entry.operation] ?? 0) + 1;
  const keys = [...new Set(entries.map((e) => e.key))].sort();
  return {
    counts,
    keys: keys.slice(0, SUMMARY_KEYS),
    truncated: keys.length > SUMMARY_KEYS,
  };
}
