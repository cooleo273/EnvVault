/**
 * Lifecycle of a change request, shared by the API (the only place it is
 * enforced), the database trigger that mirrors it, and the web app (display).
 */

export const CHANGE_REQUEST_STATUSES = [
  'DRAFT',
  'PENDING_REVIEW',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
  'EXPIRED',
  'EXECUTING',
  'APPLIED',
  'FAILED',
  'CONFLICTED',
] as const;
export type ChangeRequestStatus = (typeof CHANGE_REQUEST_STATUSES)[number];

/** What a request asks for. One request system carries every kind. */
export const CHANGE_REQUEST_KINDS = [
  'SECRET_CHANGE',
  'SNAPSHOT_RESTORE',
  'ACCESS_GRANT',
  'SECRET_ROTATION',
] as const;
export type ChangeRequestKind = (typeof CHANGE_REQUEST_KINDS)[number];

/**
 * The one kind of request that belongs to a workspace and has no project or
 * environment. It is kept out of {@link CHANGE_REQUEST_KINDS} on purpose, so
 * everything written for requests about an environment keeps its types.
 */
export const WORKSPACE_REQUEST_KIND = 'WORKSPACE_KEY_CHANGE';
export type WorkspaceRequestKind = typeof WORKSPACE_REQUEST_KIND;

/** Hours a workspace request waits when nobody else can decide it. */
export const WORKSPACE_REQUEST_DELAY_HOURS = 24;
/** Days until an undecided workspace request expires. */
export const WORKSPACE_REQUEST_TTL_DAYS = 7;

export const SECRET_CHANGE_OPERATIONS = [
  'CREATE',
  'UPDATE',
  'DELETE',
  'RESTORE',
  'ROLLBACK',
  'METADATA',
] as const;
export type SecretChangeOperation = (typeof SECRET_CHANGE_OPERATIONS)[number];

/**
 * Allowed moves. Anything absent is refused, so a finished request can never
 * be reopened and an applied one can never run twice. The same table is
 * enforced by the `change_requests_status_transition` trigger.
 */
export const CHANGE_REQUEST_TRANSITIONS: Readonly<
  Record<ChangeRequestStatus, readonly ChangeRequestStatus[]>
> = {
  DRAFT: ['PENDING_REVIEW', 'CANCELLED', 'EXPIRED'],
  PENDING_REVIEW: ['APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'DRAFT'],
  // Back to review when the proposal changes or an approval stops counting.
  APPROVED: ['EXECUTING', 'PENDING_REVIEW', 'CANCELLED', 'EXPIRED', 'CONFLICTED'],
  EXECUTING: ['APPLIED', 'FAILED', 'CONFLICTED'],
  // A conflicted proposal is revised into a new revision and reviewed again.
  CONFLICTED: ['PENDING_REVIEW', 'CANCELLED', 'EXPIRED'],
  REJECTED: [],
  CANCELLED: [],
  EXPIRED: [],
  APPLIED: [],
  FAILED: [],
};

export function canTransitionChangeRequest(
  from: ChangeRequestStatus,
  to: ChangeRequestStatus,
): boolean {
  return CHANGE_REQUEST_TRANSITIONS[from].includes(to);
}

/** States in which nothing more can happen to the request. */
export const TERMINAL_CHANGE_REQUEST_STATUSES: ReadonlySet<ChangeRequestStatus> = new Set([
  'REJECTED',
  'CANCELLED',
  'EXPIRED',
  'APPLIED',
  'FAILED',
]);

export function isTerminalChangeRequestStatus(status: ChangeRequestStatus): boolean {
  return TERMINAL_CHANGE_REQUEST_STATUSES.has(status);
}

/** States in which the requester may still change the proposal. */
export const EDITABLE_CHANGE_REQUEST_STATUSES: ReadonlySet<ChangeRequestStatus> = new Set([
  'DRAFT',
  'PENDING_REVIEW',
  'APPROVED',
  'CONFLICTED',
]);

/**
 * Independent approvals a request needs. A change request is never applied
 * on its author's word alone, so the floor is one even where the environment
 * asks for none; the environment's own setting can only raise it.
 */
export function requiredChangeApprovals(configuredApprovals: number): number {
  return Math.max(1, configuredApprovals);
}

/**
 * Direct writes are refused where the environment asks for reviewers: the
 * change must arrive as an approved request. Unprotected environments and
 * protected ones without a reviewer count keep their direct write path.
 */
export function directWritesRequireChangeRequest(environment: {
  isProtected: boolean;
  requiredApprovals: number;
}): boolean {
  return environment.isProtected && environment.requiredApprovals > 0;
}

/**
 * The permission a reviewer of each kind must hold on the environment. An
 * access request is decided by someone who could have granted that access.
 */
export const REVIEW_PERMISSION_OF: Readonly<
  Record<ChangeRequestKind, 'change_request:review' | 'access_policy:manage'>
> = {
  SECRET_CHANGE: 'change_request:review',
  SNAPSHOT_RESTORE: 'change_request:review',
  ACCESS_GRANT: 'access_policy:manage',
  SECRET_ROTATION: 'change_request:review',
};

/** The permission whoever applies an approved request of each kind must hold. */
export const APPLY_PERMISSION_OF: Readonly<
  Record<ChangeRequestKind, 'change_request:apply' | 'access_policy:manage'>
> = {
  SECRET_CHANGE: 'change_request:apply',
  SNAPSHOT_RESTORE: 'change_request:apply',
  ACCESS_GRANT: 'access_policy:manage',
  // Never applied by a person: approval hands the rotation to the engine.
  SECRET_ROTATION: 'change_request:apply',
};
