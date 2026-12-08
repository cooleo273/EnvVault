'use server';

import {
  applyChangeRequestInputSchema,
  type ChangeRequest,
  type ChangeRequestComment,
  changeRequestKindSchema,
  createChangeRequestInputSchema,
  createCommentInputSchema,
  type CreatedSecretShare,
  createSecretShareInputSchema,
  grantTemporaryAccessInputSchema,
  requestTemporaryAccessInputSchema,
  type RetrievedShare,
  reviewChangeRequestInputSchema,
  type ReviewerOptions,
  type SecretShareDetail,
  setReviewersInputSchema,
  type ShareRecipientOptions,
  type TemporaryAccessOptions,
  updateChangeRequestInputSchema,
  updateCommentInputSchema,
} from '@envvault/shared';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { failure, invalid, type SecretActionResult } from '@/features/secrets/action-helpers';
import { withApi, withApiMutation } from '@/lib/api/server-api';
import './messages';

/**
 * Change request, temporary access and sharing actions. Ids and inputs come
 * from the browser: the API authorizes every call against the caller's current
 * access and validates again. Proposed and shared values pass through here in
 * memory only; nothing is logged, cached or stored by the web server.
 *
 * Only creating and applying a request are deduplicated by the API, so only
 * those two are sent as retryable mutations.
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

/** The inbox badge lives in the workspace layout, so every page below it is stale after a change. */
function refresh(workspaceId: string): void {
  revalidatePath(`/workspaces/${workspaceId}`, 'layout');
}

async function run<T>(
  call: () => Promise<T>,
  options: { workspaceId?: string; message?: string } = {},
): Promise<SecretActionResult<T>> {
  try {
    const data = await call();
    if (options.workspaceId) refresh(options.workspaceId);
    return { ok: true, data, ...(options.message ? { message: options.message } : {}) };
  } catch (error) {
    return failure(error);
  }
}

/* ---------------------------------------------------------- change requests */

export async function createChangeRequestAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  input: unknown,
): Promise<SecretActionResult<{ id: string; status: ChangeRequest['status'] }>> {
  const scope = ids(workspaceId, projectId, environmentId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment] = scope;
  const parsed = createChangeRequestInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(
    async () => {
      const created = await withApiMutation((api) =>
        api.createChangeRequest(ws, project, environment, parsed.data),
      );
      return { id: created.id, status: created.status };
    },
    { workspaceId: ws },
  );
}

export async function reviewerOptionsAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  kind: unknown,
): Promise<SecretActionResult<ReviewerOptions>> {
  const scope = ids(workspaceId, projectId, environmentId);
  const parsedKind = changeRequestKindSchema.safeParse(kind);
  if (!scope || !parsedKind.success) return UNKNOWN;
  const [ws, project, environment] = scope;
  return run(() =>
    withApi((api) =>
      api.changeRequestReviewers(ws, project, environment, { kind: parsedKind.data }),
    ),
  );
}

export async function updateChangeRequestAction(
  workspaceId: unknown,
  projectId: unknown,
  changeRequestId: unknown,
  input: unknown,
): Promise<SecretActionResult<ChangeRequest>> {
  const scope = ids(workspaceId, projectId, changeRequestId);
  if (!scope) return UNKNOWN;
  const [ws, project, request] = scope;
  const parsed = updateChangeRequestInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(() => withApi((api) => api.updateChangeRequest(ws, project, request, parsed.data)), {
    workspaceId: ws,
    message: 'Request updated.',
  });
}

export async function submitChangeRequestAction(
  workspaceId: unknown,
  projectId: unknown,
  changeRequestId: unknown,
): Promise<SecretActionResult<ChangeRequest>> {
  const scope = ids(workspaceId, projectId, changeRequestId);
  if (!scope) return UNKNOWN;
  const [ws, project, request] = scope;
  return run(() => withApi((api) => api.submitChangeRequest(ws, project, request)), {
    workspaceId: ws,
    message: 'Submitted for review.',
  });
}

export async function cancelChangeRequestAction(
  workspaceId: unknown,
  projectId: unknown,
  changeRequestId: unknown,
): Promise<SecretActionResult<ChangeRequest>> {
  const scope = ids(workspaceId, projectId, changeRequestId);
  if (!scope) return UNKNOWN;
  const [ws, project, request] = scope;
  return run(() => withApi((api) => api.cancelChangeRequest(ws, project, request)), {
    workspaceId: ws,
    message: 'Request cancelled.',
  });
}

export async function decideChangeRequestAction(
  workspaceId: unknown,
  projectId: unknown,
  changeRequestId: unknown,
  decision: unknown,
  input: unknown,
): Promise<SecretActionResult<ChangeRequest>> {
  const scope = ids(workspaceId, projectId, changeRequestId);
  if (!scope || (decision !== 'approve' && decision !== 'reject')) return UNKNOWN;
  const [ws, project, request] = scope;
  const parsed = reviewChangeRequestInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(
    () =>
      withApi((api) =>
        decision === 'approve'
          ? api.approveChangeRequest(ws, project, request, parsed.data)
          : api.rejectChangeRequest(ws, project, request, parsed.data),
      ),
    {
      workspaceId: ws,
      message: decision === 'approve' ? 'Approval recorded.' : 'Request rejected.',
    },
  );
}

/** Succeeds whenever the run started: the returned status says whether the change landed. */
export async function applyChangeRequestAction(
  workspaceId: unknown,
  projectId: unknown,
  changeRequestId: unknown,
  input: unknown,
): Promise<SecretActionResult<ChangeRequest>> {
  const scope = ids(workspaceId, projectId, changeRequestId);
  if (!scope) return UNKNOWN;
  const [ws, project, request] = scope;
  const parsed = applyChangeRequestInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(
    () => withApiMutation((api) => api.applyChangeRequest(ws, project, request, parsed.data)),
    { workspaceId: ws },
  );
}

export async function setReviewersAction(
  workspaceId: unknown,
  projectId: unknown,
  changeRequestId: unknown,
  input: unknown,
): Promise<SecretActionResult<ChangeRequest>> {
  const scope = ids(workspaceId, projectId, changeRequestId);
  if (!scope) return UNKNOWN;
  const [ws, project, request] = scope;
  const parsed = setReviewersInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(
    () => withApi((api) => api.setChangeRequestReviewers(ws, project, request, parsed.data)),
    { workspaceId: ws, message: 'Reviewers updated.' },
  );
}

/* ----------------------------------------------------------------- comments */

export async function createCommentAction(
  workspaceId: unknown,
  projectId: unknown,
  changeRequestId: unknown,
  input: unknown,
): Promise<SecretActionResult<ChangeRequestComment>> {
  const scope = ids(workspaceId, projectId, changeRequestId);
  if (!scope) return UNKNOWN;
  const [ws, project, request] = scope;
  const parsed = createCommentInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(
    () => withApi((api) => api.createChangeRequestComment(ws, project, request, parsed.data)),
    { workspaceId: ws },
  );
}

export async function updateCommentAction(
  workspaceId: unknown,
  projectId: unknown,
  changeRequestId: unknown,
  commentId: unknown,
  input: unknown,
): Promise<SecretActionResult<ChangeRequestComment>> {
  const scope = ids(workspaceId, projectId, changeRequestId, commentId);
  if (!scope) return UNKNOWN;
  const [ws, project, request, comment] = scope;
  const parsed = updateCommentInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(
    () =>
      withApi((api) => api.updateChangeRequestComment(ws, project, request, comment, parsed.data)),
    { workspaceId: ws },
  );
}

export async function deleteCommentAction(
  workspaceId: unknown,
  projectId: unknown,
  changeRequestId: unknown,
  commentId: unknown,
): Promise<SecretActionResult<null>> {
  const scope = ids(workspaceId, projectId, changeRequestId, commentId);
  if (!scope) return UNKNOWN;
  const [ws, project, request, comment] = scope;
  return run(
    async () => {
      await withApi((api) => api.deleteChangeRequestComment(ws, project, request, comment));
      return null;
    },
    { workspaceId: ws, message: 'Comment deleted.' },
  );
}

export async function setCommentResolvedAction(
  workspaceId: unknown,
  projectId: unknown,
  changeRequestId: unknown,
  commentId: unknown,
  resolved: unknown,
): Promise<SecretActionResult<ChangeRequestComment>> {
  const scope = ids(workspaceId, projectId, changeRequestId, commentId);
  if (!scope || typeof resolved !== 'boolean') return UNKNOWN;
  const [ws, project, request, comment] = scope;
  return run(
    () =>
      withApi((api) =>
        resolved
          ? api.resolveChangeRequestComment(ws, project, request, comment)
          : api.reopenChangeRequestComment(ws, project, request, comment),
      ),
    { workspaceId: ws },
  );
}

/* --------------------------------------------------------- temporary access */

export interface AccessEnvironmentOption {
  id: string;
  name: string;
  isProtected: boolean;
}

export async function accessEnvironmentsAction(
  workspaceId: unknown,
  projectId: unknown,
): Promise<SecretActionResult<AccessEnvironmentOption[]>> {
  const scope = ids(workspaceId, projectId);
  if (!scope) return UNKNOWN;
  const [ws, project] = scope;
  return run(async () => {
    const list = await withApi((api) => api.listEnvironments(ws, project, { pageSize: 200 }));
    return list.items.map((e) => ({ id: e.id, name: e.name, isProtected: e.isProtected }));
  });
}

export async function temporaryAccessOptionsAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
): Promise<SecretActionResult<TemporaryAccessOptions>> {
  const scope = ids(workspaceId, projectId, environmentId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment] = scope;
  return run(() => withApi((api) => api.temporaryAccessOptions(ws, project, environment)));
}

export async function grantTemporaryAccessAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  input: unknown,
): Promise<SecretActionResult<{ id: string }>> {
  const scope = ids(workspaceId, projectId, environmentId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment] = scope;
  const parsed = grantTemporaryAccessInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(
    async () => {
      const grant = await withApi((api) =>
        api.grantTemporaryAccess(ws, project, environment, parsed.data),
      );
      return { id: grant.id };
    },
    { workspaceId: ws, message: 'Temporary access granted.' },
  );
}

export async function requestTemporaryAccessAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  input: unknown,
): Promise<SecretActionResult<{ changeRequestId: string }>> {
  const scope = ids(workspaceId, projectId, environmentId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment] = scope;
  const parsed = requestTemporaryAccessInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(
    () => withApi((api) => api.requestTemporaryAccess(ws, project, environment, parsed.data)),
    { workspaceId: ws },
  );
}

export async function revokeTemporaryAccessAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  grantId: unknown,
): Promise<SecretActionResult<null>> {
  const scope = ids(workspaceId, projectId, environmentId, grantId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment, grant] = scope;
  return run(
    async () => {
      await withApi((api) => api.revokeTemporaryAccess(ws, project, environment, grant));
      return null;
    },
    { workspaceId: ws, message: 'Access revoked.' },
  );
}

/* ------------------------------------------------------------ secret shares */

export async function shareRecipientsAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
): Promise<SecretActionResult<ShareRecipientOptions>> {
  const scope = ids(workspaceId, projectId, environmentId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment] = scope;
  return run(() => withApi((api) => api.secretShareRecipients(ws, project, environment)));
}

/**
 * The only response that carries a link token. It is sent without an
 * idempotency key so the API never stores it, and nothing here keeps it: the
 * dialog shows it once and drops it.
 */
export async function createShareAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  secretId: unknown,
  input: unknown,
): Promise<SecretActionResult<CreatedSecretShare>> {
  const scope = ids(workspaceId, projectId, environmentId, secretId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment, secret] = scope;
  const parsed = createSecretShareInputSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  return run(
    () => withApi((api) => api.createSecretShare(ws, project, environment, secret, parsed.data)),
    { workspaceId: ws },
  );
}

export async function shareDetailAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  shareId: unknown,
): Promise<SecretActionResult<SecretShareDetail>> {
  const scope = ids(workspaceId, projectId, environmentId, shareId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment, share] = scope;
  return run(() => withApi((api) => api.secretShare(ws, project, environment, share)));
}

export async function revokeShareAction(
  workspaceId: unknown,
  projectId: unknown,
  environmentId: unknown,
  shareId: unknown,
): Promise<SecretActionResult<null>> {
  const scope = ids(workspaceId, projectId, environmentId, shareId);
  if (!scope) return UNKNOWN;
  const [ws, project, environment, share] = scope;
  return run(
    async () => {
      await withApi((api) => api.revokeSecretShare(ws, project, environment, share));
      return null;
    },
    { workspaceId: ws, message: 'Share revoked. It can no longer be opened.' },
  );
}

/**
 * Uses up one retrieval and relays the value. Like a reveal, nothing is
 * revalidated: the value must not enter any cached payload, and the call is
 * never repeated automatically because each attempt counts.
 */
export async function retrieveReceivedShareAction(
  shareId: unknown,
): Promise<SecretActionResult<RetrievedShare>> {
  const scope = ids(shareId);
  if (!scope) return UNKNOWN;
  return run(() => withApi((api) => api.retrieveReceivedShare(scope[0])));
}
