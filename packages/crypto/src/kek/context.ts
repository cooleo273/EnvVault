import { AAD_DOMAINS, encodeAad } from '../aad.js';
import { CryptoInputError } from '../errors.js';
import type { DataKeyContext } from '../provider.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Names one version of one workspace's key encryption key. */
export interface WorkspaceKekReference {
  readonly workspaceId: string;
  /** Id of the stored key row. */
  readonly keyId: string;
  readonly keyVersion: number;
}

/**
 * The context a root provider binds a wrapped workspace KEK to. A wrapping
 * copied to another workspace, key row or version does not unwrap.
 */
export function workspaceKekContext(reference: WorkspaceKekReference): DataKeyContext {
  for (const name of ['workspaceId', 'keyId'] as const) {
    if (typeof reference[name] !== 'string' || !UUID_PATTERN.test(reference[name])) {
      throw new CryptoInputError(`Key context field ${name} must be a lowercase UUID`);
    }
  }
  if (!Number.isSafeInteger(reference.keyVersion) || reference.keyVersion < 1) {
    throw new CryptoInputError('Key context field keyVersion must be a positive integer');
  }
  return {
    purpose: 'workspace-kek',
    fields: [
      ['workspaceId', reference.workspaceId],
      // Not `keyId` and `keyVersion`: a root provider adds its own fields under those names.
      ['kekId', reference.keyId],
      ['kekVersion', String(reference.keyVersion)],
    ],
  };
}

/**
 * The bytes handed to a root provider as its own binding (the Transit
 * derivation context). Same canonical encoding as every other AAD here.
 */
export function encodeProviderContext(context: DataKeyContext): Buffer {
  return encodeAad(AAD_DOMAINS.workspaceKekWrap, [['purpose', context.purpose], ...context.fields]);
}
