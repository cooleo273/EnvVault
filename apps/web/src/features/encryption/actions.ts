'use server';

import {
  createWorkspaceKeyChangeInputSchema,
  type KeyProviderCheck,
  reviewChangeRequestInputSchema,
  type RotateWorkspaceKeyResult,
  vaultTransitSettingsSchema,
  type WorkspaceChangeRequest,
} from '@envvault/shared';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { failure, invalid, type SecretActionResult } from '@/features/secrets/action-helpers';
import { withApi } from '@/lib/api/server-api';
import '@/features/collaboration/messages';

/**
 * Actions of the Encryption tab. The API authorizes every call and asks for a
 * password confirmation where one is needed. A credential typed into the setup
 * form passes through here in memory on its way to the API: it is never logged,
 * cached or returned, and no call carries an idempotency key, because a keyed
 * request is stored.
 */

const id = z.uuid();
const UNKNOWN = { ok: false as const, message: 'Not found.' };

async function run<T>(
  workspaceId: string,
  call: () => Promise<T>,
  message?: string,
): Promise<SecretActionResult<T>> {
  try {
    const data = await call();
    revalidatePath(`/workspaces/${workspaceId}`, 'layout');
    return { ok: true, data, ...(message ? { message } : {}) };
  } catch (error) {
    return failure(error);
  }
}

/** Field errors only: the API checks the same schema, this spares a round trip and a step up. */
function transitProblems(settings: unknown): SecretActionResult<never> | null {
  const parsed = vaultTransitSettingsSchema.safeParse(settings);
  return parsed.success ? null : invalid(parsed.error);
}

export async function checkKeyProviderAction(
  workspaceId: unknown,
  settings: unknown,
): Promise<SecretActionResult<KeyProviderCheck>> {
  const workspace = id.safeParse(workspaceId);
  if (!workspace.success) return UNKNOWN;
  const problems = transitProblems(settings);
  if (problems) return problems;
  try {
    const data = await withApi((api) =>
      api.checkKeyProvider(workspace.data, {
        provider: 'VAULT_TRANSIT',
        settings: settings as Record<string, unknown>,
      }),
    );
    return { ok: true, data };
  } catch (error) {
    return failure(error);
  }
}

export async function proposeKeyChangeAction(
  workspaceId: unknown,
  input: unknown,
): Promise<SecretActionResult<WorkspaceChangeRequest>> {
  const workspace = id.safeParse(workspaceId);
  if (!workspace.success) return UNKNOWN;
  const parsed = createWorkspaceKeyChangeInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  if (parsed.data.provider === 'VAULT_TRANSIT') {
    const problems = transitProblems(parsed.data.settings);
    if (problems) return problems;
  }
  return run(
    workspace.data,
    () => withApi((api) => api.proposeWorkspaceKeyChange(workspace.data, parsed.data)),
    'Key change proposed.',
  );
}

export async function rotateWorkspaceKeyAction(
  workspaceId: unknown,
): Promise<SecretActionResult<RotateWorkspaceKeyResult>> {
  const workspace = id.safeParse(workspaceId);
  if (!workspace.success) return UNKNOWN;
  return run(
    workspace.data,
    () => withApi((api) => api.rotateWorkspaceKey(workspace.data)),
    'A new version of the workspace key is in use.',
  );
}

const DECIDED = {
  approve: 'Key change approved.',
  reject: 'Key change rejected.',
  cancel: 'Key change cancelled.',
} as const;

export async function decideKeyChangeAction(
  workspaceId: unknown,
  changeRequestId: unknown,
  decision: unknown,
  review?: unknown,
): Promise<SecretActionResult<WorkspaceChangeRequest>> {
  const workspace = id.safeParse(workspaceId);
  const request = id.safeParse(changeRequestId);
  const action = z.enum(['approve', 'reject', 'cancel']).safeParse(decision);
  if (!workspace.success || !request.success || !action.success) return UNKNOWN;
  if (action.data === 'cancel') {
    return run(
      workspace.data,
      () => withApi((api) => api.cancelWorkspaceChangeRequest(workspace.data, request.data)),
      DECIDED.cancel,
    );
  }
  const parsed = reviewChangeRequestInputSchema.safeParse(review);
  if (!parsed.success) return invalid(parsed.error);
  const verb = action.data;
  return run(
    workspace.data,
    () =>
      withApi((api) =>
        verb === 'approve'
          ? api.approveWorkspaceChangeRequest(workspace.data, request.data, parsed.data)
          : api.rejectWorkspaceChangeRequest(workspace.data, request.data, parsed.data),
      ),
    DECIDED[verb],
  );
}
