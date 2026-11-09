'use server';

import {
  type AutomationRule,
  createAutomationRuleInputSchema,
  decideApprovalInputSchema,
  type IntegrationApproval,
  type SyncJob,
  updateAutomationRuleInputSchema,
} from '@envvault/shared';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { failure, invalid, type SecretActionResult } from '@/features/secrets/action-helpers';
import { withApi } from '@/lib/api/server-api';
import { projectPath } from '@/lib/projects/server';

/**
 * Job, rule and approval actions. Ids and inputs come from the browser; the
 * API authorizes every call. Nothing here is retried automatically.
 */

const id = z.uuid();
const UNKNOWN = { ok: false as const, message: 'Not found.' };
type Result<T> = Promise<SecretActionResult<T>>;

function ids(...values: unknown[]): string[] | null {
  const out: string[] = [];
  for (const value of values) {
    const parsed = id.safeParse(value);
    if (!parsed.success) return null;
    out.push(parsed.data);
  }
  return out;
}

async function call<T>(
  workspaceId: string,
  projectId: string,
  run: () => Promise<T>,
  message?: string,
): Result<T> {
  try {
    const data = await run();
    revalidatePath(`${projectPath(workspaceId, projectId)}/integrations`, 'layout');
    return { ok: true, data, ...(message ? { message } : {}) };
  } catch (error) {
    return failure(error);
  }
}

export async function cancelJobAction(
  ws: unknown,
  project: unknown,
  job: unknown,
): Result<SyncJob> {
  const scope = ids(ws, project, job);
  if (!scope) return UNKNOWN;
  const [w, p, j] = scope as [string, string, string];
  return call(w, p, () => withApi((api) => api.cancelSyncJob(w, p, j)), 'Cancellation requested.');
}

export async function retryJobAction(ws: unknown, project: unknown, job: unknown): Result<SyncJob> {
  const scope = ids(ws, project, job);
  if (!scope) return UNKNOWN;
  const [w, p, j] = scope as [string, string, string];
  return call(w, p, () => withApi((api) => api.retrySyncJob(w, p, j)), 'Retry queued.');
}

export async function createRuleAction(
  ws: unknown,
  project: unknown,
  input: unknown,
): Result<AutomationRule> {
  const scope = ids(ws, project);
  if (!scope) return UNKNOWN;
  const [w, p] = scope as [string, string];
  const parsed = createAutomationRuleInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return call(
    w,
    p,
    () => withApi((api) => api.createAutomationRule(w, p, parsed.data)),
    'Rule created.',
  );
}

export async function updateRuleAction(
  ws: unknown,
  project: unknown,
  rule: unknown,
  input: unknown,
): Result<AutomationRule> {
  const scope = ids(ws, project, rule);
  if (!scope) return UNKNOWN;
  const [w, p, r] = scope as [string, string, string];
  const parsed = updateAutomationRuleInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return call(
    w,
    p,
    () => withApi((api) => api.updateAutomationRule(w, p, r, parsed.data)),
    'Rule updated.',
  );
}

export async function deleteRuleAction(ws: unknown, project: unknown, rule: unknown): Result<null> {
  const scope = ids(ws, project, rule);
  if (!scope) return UNKNOWN;
  const [w, p, r] = scope as [string, string, string];
  return call(
    w,
    p,
    async () => {
      await withApi((api) => api.deleteAutomationRule(w, p, r));
      return null;
    },
    'Rule deleted.',
  );
}

export async function runRuleAction(ws: unknown, project: unknown, rule: unknown): Result<SyncJob> {
  const scope = ids(ws, project, rule);
  if (!scope) return UNKNOWN;
  const [w, p, r] = scope as [string, string, string];
  return call(w, p, () => withApi((api) => api.runAutomationRule(w, p, r)), 'Run queued.');
}

export async function requestPolicyAction(
  ws: unknown,
  project: unknown,
  rule: unknown,
): Result<IntegrationApproval> {
  const scope = ids(ws, project, rule);
  if (!scope) return UNKNOWN;
  const [w, p, r] = scope as [string, string, string];
  return call(
    w,
    p,
    () => withApi((api) => api.requestAutomationPolicy(w, p, r)),
    'Policy requested. A reviewer can approve it under Approvals.',
  );
}

export async function decideApprovalAction(
  ws: unknown,
  project: unknown,
  approval: unknown,
  decision: unknown,
  input: unknown,
): Result<IntegrationApproval> {
  const scope = ids(ws, project, approval);
  if (!scope || (decision !== 'approve' && decision !== 'deny')) return UNKNOWN;
  const [w, p, a] = scope as [string, string, string];
  const parsed = decideApprovalInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return call(
    w,
    p,
    () =>
      withApi((api) =>
        decision === 'approve'
          ? api.approveIntegration(w, p, a, parsed.data)
          : api.denyIntegration(w, p, a, parsed.data),
      ),
    decision === 'approve' ? 'Approved.' : 'Denied.',
  );
}

export async function cancelApprovalAction(
  ws: unknown,
  project: unknown,
  approval: unknown,
): Result<IntegrationApproval> {
  const scope = ids(ws, project, approval);
  if (!scope) return UNKNOWN;
  const [w, p, a] = scope as [string, string, string];
  return call(w, p, () => withApi((api) => api.cancelIntegrationApproval(w, p, a)), 'Withdrawn.');
}
