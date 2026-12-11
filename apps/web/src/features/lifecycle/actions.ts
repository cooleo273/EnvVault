'use server';

import {
  ALERT_TYPES,
  type DetectionRuleList,
  type LifecycleEntry,
  lifecyclePolicyInputSchema,
  requestRotationInputSchema,
  retryRotationInputSchema,
  type Rotation,
  type RotationPreview,
  type SecurityAlert,
  updateDetectionRuleInputSchema,
  updateSecurityAlertInputSchema,
  type VerificationResult,
} from '@envvault/shared';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { failure, invalid, type SecretActionResult } from '@/features/secrets/action-helpers';
import { withApi } from '@/lib/api/server-api';
import '@/features/collaboration/messages';
import './messages';

/**
 * Lifecycle, rotation and alert actions. The API authorizes every call. The
 * one value that passes through is the replacement typed for a manual
 * rotation: it is relayed in memory, never logged, cached or echoed back, and
 * no call here carries an idempotency key, because a keyed request is stored.
 */

const id = z.uuid();
const UNKNOWN = { ok: false as const, message: 'Not found.' };

function ids<const T extends readonly unknown[]>(...values: T): { [K in keyof T]: string } | null {
  const out: string[] = [];
  for (const value of values) {
    const parsed = id.safeParse(value);
    if (!parsed.success) return null;
    out.push(parsed.data);
  }
  return out as { [K in keyof T]: string };
}

async function run<T>(
  call: () => Promise<T>,
  options: { workspaceId?: string; message?: string } = {},
): Promise<SecretActionResult<T>> {
  try {
    const data = await call();
    // Summary tiles, tables and the approvals badge all sit under the workspace layout.
    if (options.workspaceId) revalidatePath(`/workspaces/${options.workspaceId}`, 'layout');
    return { ok: true, data, ...(options.message ? { message: options.message } : {}) };
  } catch (error) {
    return failure(error);
  }
}

/* ----------------------------------------------------------------- policy */

export async function setLifecyclePolicyAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  secretId: unknown,
  input: unknown,
): Promise<SecretActionResult<LifecycleEntry>> {
  const scope = ids(workspaceId, projectId, environmentId, secretId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment, secret] = scope;
  const parsed = lifecyclePolicyInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(
    () => withApi((api) => api.setLifecyclePolicy(ws, project, environment, secret, parsed.data)),
    { workspaceId: ws, message: 'Lifecycle policy saved.' },
  );
}

export async function deleteLifecyclePolicyAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  secretId: unknown,
): Promise<SecretActionResult<null>> {
  const scope = ids(workspaceId, projectId, environmentId, secretId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment, secret] = scope;
  return run(
    async () => {
      await withApi((api) => api.deleteLifecyclePolicy(ws, project, environment, secret));
      return null;
    },
    { workspaceId: ws, message: 'Lifecycle policy removed.' },
  );
}

export async function setRotationPausedAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  secretId: unknown,
  paused: unknown,
): Promise<SecretActionResult<LifecycleEntry>> {
  const scope = ids(workspaceId, projectId, environmentId, secretId);
  if (!scope || typeof paused !== 'boolean') return UNKNOWN;
  const [ws, project, environment, secret] = scope;
  return run(
    () =>
      withApi((api) =>
        paused
          ? api.pauseRotationSchedule(ws, project, environment, secret)
          : api.resumeRotationSchedule(ws, project, environment, secret),
      ),
    {
      workspaceId: ws,
      message: paused ? 'Rotation schedule paused.' : 'Rotation schedule resumed.',
    },
  );
}

export async function verifyCredentialAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  secretId: unknown,
): Promise<SecretActionResult<VerificationResult>> {
  const scope = ids(workspaceId, projectId, environmentId, secretId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment, secret] = scope;
  return run(() => withApi((api) => api.verifyCredential(ws, project, environment, secret)), {
    workspaceId: ws,
  });
}

/* -------------------------------------------------------------- rotations */

export async function previewRotationAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  secretId: unknown,
): Promise<SecretActionResult<RotationPreview>> {
  const scope = ids(workspaceId, projectId, environmentId, secretId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment, secret] = scope;
  return run(() => withApi((api) => api.previewRotation(ws, project, environment, secret)));
}

type RotationRef = Pick<Rotation, 'id' | 'status' | 'changeRequestId'>;

const ref = (rotation: Rotation): RotationRef => ({
  id: rotation.id,
  status: rotation.status,
  changeRequestId: rotation.changeRequestId,
});

/** `input.value`, when present, is the replacement. Validation errors name fields, never contents. */
export async function requestRotationAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  secretId: unknown,
  input: unknown,
): Promise<SecretActionResult<RotationRef>> {
  const scope = ids(workspaceId, projectId, environmentId, secretId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment, secret] = scope;
  const parsed = requestRotationInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(
    async () =>
      ref(
        await withApi((api) => api.requestRotation(ws, project, environment, secret, parsed.data)),
      ),
    { workspaceId: ws },
  );
}

export async function cancelRotationAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  rotationId: unknown,
): Promise<SecretActionResult<RotationRef>> {
  const scope = ids(workspaceId, projectId, environmentId, rotationId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment, rotation] = scope;
  return run(
    async () => ref(await withApi((api) => api.cancelRotation(ws, project, environment, rotation))),
    { workspaceId: ws, message: 'Rotation cancelled.' },
  );
}

/** A retry may continue the same rotation or start a new one; the returned id says which. */
export async function retryRotationAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  rotationId: unknown,
  input: unknown,
): Promise<SecretActionResult<RotationRef>> {
  const scope = ids(workspaceId, projectId, environmentId, rotationId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment, rotation] = scope;
  const parsed = retryRotationInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(
    async () =>
      ref(
        await withApi((api) => api.retryRotation(ws, project, environment, rotation, parsed.data)),
      ),
    { workspaceId: ws, message: 'Retry started.' },
  );
}

/* ----------------------------------------------------------------- alerts */

export async function updateSecurityAlertAction(
  workspaceId: unknown,
  alertId: unknown,
  input: unknown,
): Promise<SecretActionResult<SecurityAlert>> {
  const scope = ids(workspaceId, alertId);
  if (!scope) return UNKNOWN;
  const [ws, alert] = scope;
  const parsed = updateSecurityAlertInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(() => withApi((api) => api.updateSecurityAlert(ws, alert, parsed.data)), {
    workspaceId: ws,
  });
}

export async function updateDetectionRuleAction(
  workspaceId: unknown,
  ruleKey: unknown,
  input: unknown,
): Promise<SecretActionResult<DetectionRuleList>> {
  const scope = ids(workspaceId);
  const key = z.enum(ALERT_TYPES).safeParse(ruleKey);
  if (!scope || !key.success) return UNKNOWN;
  const [ws] = scope;
  const parsed = updateDetectionRuleInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(() => withApi((api) => api.updateDetectionRule(ws, key.data, parsed.data)), {
    workspaceId: ws,
    message: 'Detection rule saved.',
  });
}
