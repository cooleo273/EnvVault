import {
  CHANGE_REQUEST_VIEWS,
  type ChangeRequestComment,
  type ChangeRequestItem,
  type ChangeRequestStatus,
  type ChangeRequestSummary,
  type ChangeRequestView,
  COLLABORATION_LIMITS,
  type ApprovalInboxItem,
  type SecretChangeOperation,
  type SecretShare,
  type TemporaryAccessGrant,
} from '@envvault/shared';
import type { StatusTone } from '@/design/tokens';

export const CHANGE_REQUEST_STATUS: Record<
  ChangeRequestStatus,
  { label: string; tone: StatusTone }
> = {
  DRAFT: { label: 'Draft', tone: 'neutral' },
  PENDING_REVIEW: { label: 'Pending review', tone: 'warning' },
  APPROVED: { label: 'Approved', tone: 'info' },
  REJECTED: { label: 'Rejected', tone: 'danger' },
  CANCELLED: { label: 'Cancelled', tone: 'neutral' },
  EXPIRED: { label: 'Expired', tone: 'neutral' },
  EXECUTING: { label: 'Applying', tone: 'info' },
  APPLIED: { label: 'Applied', tone: 'success' },
  FAILED: { label: 'Failed', tone: 'danger' },
  CONFLICTED: { label: 'Conflicted', tone: 'danger' },
};

/**
 * A rotation request is never applied by a person: approving it releases the
 * rotation to its worker, so APPLIED says only that, not how the rotation went.
 */
export function requestStatus(
  operation: string,
  status: ChangeRequestStatus,
): { label: string; tone: StatusTone } {
  if (operation === 'SECRET_ROTATION' && status === 'APPLIED') {
    return { label: 'Approved and released', tone: 'success' };
  }
  return CHANGE_REQUEST_STATUS[status];
}

const OPERATION_LABELS: Record<string, string> = {
  SECRET_CHANGE: 'Variable change',
  SNAPSHOT_RESTORE: 'Snapshot restore',
  ACCESS_GRANT: 'Temporary access',
  SECRET_ROTATION: 'Credential rotation',
  SYNC_RUN: 'Integration run',
  AUTOMATION_POLICY: 'Automation policy',
};

/** Unknown operations (a newer API) are shown as written rather than hidden. */
export function operationLabel(operation: string): string {
  return OPERATION_LABELS[operation] ?? operation.toLowerCase().replaceAll('_', ' ');
}

/** The inbox tabs, in order. `all` stays reachable by URL but has no tab. */
export const INBOX_TABS: readonly { view: ChangeRequestView; label: string; empty: string }[] = [
  { view: 'pending_review', label: 'Pending my review', empty: 'Nothing is waiting for you.' },
  { view: 'requested', label: 'Requested by me', empty: 'You have not requested anything.' },
  { view: 'approved', label: 'Approved', empty: 'No approved requests are waiting to be applied.' },
  { view: 'rejected', label: 'Rejected', empty: 'No rejected requests.' },
  { view: 'expired', label: 'Expired', empty: 'No expired requests.' },
  { view: 'completed', label: 'Completed', empty: 'No completed requests.' },
];

export function parseView(
  value: string | undefined,
  fallback: ChangeRequestView,
): ChangeRequestView {
  return CHANGE_REQUEST_VIEWS.find((view) => view === value) ?? fallback;
}

export function changeRequestHref(workspaceId: string, projectId: string, id: string): string {
  return `/workspaces/${workspaceId}/projects/${projectId}/change-requests/${id}`;
}

/** A project list row in the shape of an inbox row, so both pages share one table. */
export function toInboxItem(request: ChangeRequestSummary): ApprovalInboxItem {
  return {
    source: 'change_request',
    id: request.id,
    title: request.title,
    operation: request.kind,
    status: request.status,
    project: request.project,
    environment: request.environment,
    requestedBy: request.requestedBy,
    requiredApprovals: request.requiredApprovals,
    approvals: request.approvals,
    createdAt: request.createdAt,
    expiresAt: request.expiresAt,
    link: changeRequestHref(request.workspaceId, request.project.id, request.id),
    viewer: { isRequester: request.viewer.isRequester, canReview: request.viewer.canReview },
  };
}

export function personName(
  person: { email: string; displayName: string | null } | null | undefined,
): string {
  if (!person) return 'A removed user';
  return person.displayName ?? person.email;
}

const ITEM_VERBS: Record<SecretChangeOperation, string> = {
  CREATE: 'Create',
  UPDATE: 'Update',
  DELETE: 'Delete',
  RESTORE: 'Restore',
  ROLLBACK: 'Roll back',
  METADATA: 'Edit details',
};

const METADATA_FIELD_LABELS: Record<string, string> = {
  key: 'name',
  type: 'type',
  description: 'description',
  category: 'category',
  tags: 'tags',
  isRequired: 'required flag',
  inheritable: 'inheritable flag',
};

/** What one proposed operation does, in words. Values are never part of it. */
export function describeItem(item: ChangeRequestItem): { verb: string; facts: string[] } {
  const facts: string[] = [];
  if (item.changesValue) facts.push('Changes value');
  if (item.targetVersion !== null) facts.push(`Back to version ${String(item.targetVersion)}`);
  if (item.renamedTo) facts.push(`Renamed to ${item.renamedTo}`);
  const fields = item.metadataFields
    .filter((field) => !(field === 'key' && item.renamedTo))
    .map((field) => METADATA_FIELD_LABELS[field] ?? field);
  if (fields.length > 0) facts.push(`Sets ${fields.join(', ')}`);
  if (item.expectedRevision !== null) {
    facts.push(`Written against revision ${String(item.expectedRevision)}`);
  }
  return { verb: ITEM_VERBS[item.operation], facts };
}

function plural(count: number, unit: string): string {
  return `${String(count)} ${unit}${count === 1 ? '' : 's'}`;
}

/** 90 becomes "1 hour 30 minutes"; whole days and hours drop the smaller unit. */
export function formatDuration(minutes: number): string {
  const whole = Math.max(0, Math.round(minutes));
  if (whole < 60) return plural(whole, 'minute');
  const days = Math.floor(whole / 1440);
  const hours = Math.floor((whole % 1440) / 60);
  const rest = whole % 60;
  const parts = [
    ...(days > 0 ? [plural(days, 'day')] : []),
    ...(hours > 0 ? [plural(hours, 'hour')] : []),
    ...(days === 0 && rest > 0 ? [plural(rest, 'minute')] : []),
  ];
  return parts.join(' ');
}

export function formatRemaining(seconds: number): string {
  if (seconds <= 0) return 'Ended';
  if (seconds < 60) return 'Less than a minute left';
  return `${formatDuration(Math.floor(seconds / 60))} left`;
}

const DURATION_CHOICES = [15, 30, 60, 240, 480, 1440, 4320, 10_080, 43_200];

/** Preset durations that fit under the limit, always ending with the limit itself. */
export function durationOptions(
  maxMinutes: number,
  minMinutes: number = COLLABORATION_LIMITS.temporaryAccessMinMinutes,
): { minutes: number; label: string }[] {
  const fitting = DURATION_CHOICES.filter((m) => m >= minMinutes && m < maxMinutes);
  return [...fitting, maxMinutes].map((minutes) => ({ minutes, label: formatDuration(minutes) }));
}

/** Expiry presets for a share. An anonymous link lives at most a day. */
export function shareExpiryOptions(anonymous: boolean): { minutes: number; label: string }[] {
  const max = anonymous
    ? COLLABORATION_LIMITS.linkShareMaxMinutes
    : COLLABORATION_LIMITS.shareMaxMinutes;
  return durationOptions(max, COLLABORATION_LIMITS.shareMinMinutes);
}

export function shareMaxRetrievals(anonymous: boolean): number {
  return anonymous
    ? COLLABORATION_LIMITS.linkShareMaxRetrievals
    : COLLABORATION_LIMITS.shareMaxRetrievals;
}

export const SHARE_STATUS: Record<SecretShare['status'], { label: string; tone: StatusTone }> = {
  ACTIVE: { label: 'Active', tone: 'success' },
  EXPIRED: { label: 'Expired', tone: 'neutral' },
  REVOKED: { label: 'Revoked', tone: 'danger' },
  EXHAUSTED: { label: 'Used up', tone: 'neutral' },
};

export const GRANT_STATUS: Record<
  TemporaryAccessGrant['status'],
  { label: string; tone: StatusTone }
> = {
  ACTIVE: { label: 'Active', tone: 'success' },
  EXPIRED: { label: 'Expired', tone: 'neutral' },
  REVOKED: { label: 'Revoked', tone: 'danger' },
};

export interface CommentThread {
  comment: ChangeRequestComment;
  replies: ChangeRequestComment[];
}

/**
 * Top level comments in the order given, each with its replies. A reply whose
 * parent is missing from the list is shown at the top level rather than lost.
 */
export function threadComments(items: readonly ChangeRequestComment[]): CommentThread[] {
  const threads = new Map<string, CommentThread>();
  for (const comment of items) {
    if (comment.parentId === null) threads.set(comment.id, { comment, replies: [] });
  }
  for (const comment of items) {
    if (comment.parentId === null) continue;
    const parent = threads.get(comment.parentId);
    if (parent) parent.replies.push(comment);
    else threads.set(comment.id, { comment, replies: [] });
  }
  return [...threads.values()];
}

const ACTIVITY_LABELS: Record<string, string> = {
  'change_request.created': 'Request created',
  'change_request.submitted': 'Submitted for review',
  'change_request.updated': 'Request edited',
  'change_request.revised': 'Proposal revised',
  'change_request.approved': 'Approved',
  'change_request.rejected': 'Rejected',
  'change_request.cancelled': 'Cancelled',
  'change_request.expired': 'Expired',
  'change_request.applied': 'Applied',
  'change_request.failed': 'Apply failed',
  'change_request.conflicted': 'Apply stopped by a conflict',
  'change_request.reviewers_changed': 'Reviewers changed',
  'change_request.comment_added': 'Comment added',
  'change_request.comment_edited': 'Comment edited',
  'change_request.comment_deleted': 'Comment deleted',
  'change_request.comment_resolved': 'Comment resolved',
  'change_request.comment_reopened': 'Comment reopened',
};

export function activityLabel(action: string, kind?: string): string {
  if (kind === 'SECRET_ROTATION' && action === 'change_request.applied') {
    return 'Approved and released';
  }
  const known = ACTIVITY_LABELS[action];
  if (known) return known;
  const words = (action.split('.').at(-1) ?? action).replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const DATE_TIME = new Intl.DateTimeFormat('en', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});

/** UTC and labelled as such, so the server render and the browser agree. */
export function when(iso: string | null): string {
  return iso ? `${DATE_TIME.format(new Date(iso))} UTC` : 'Never';
}
