import { API_ERROR_MESSAGES } from '@/features/workspaces/messages';

Object.assign(API_ERROR_MESSAGES, {
  CHANGE_REQUEST_REQUIRED:
    'This environment asks for reviewers. Propose the change as a change request instead.',
  CHANGE_REQUEST_NOT_EDITABLE: 'This request can no longer be edited.',
  CHANGE_REQUEST_INVALID_STATE: 'The request is not in a state that allows this. Reload to see it.',
  CHANGE_REQUEST_SELF_REVIEW: 'You cannot review your own request.',
  CHANGE_REQUEST_ALREADY_REVIEWED: 'You already reviewed this revision.',
  CHANGE_REQUEST_STALE:
    'The proposal changed since you opened it. Reload, read it again, then decide.',
  CHANGE_REQUEST_NOT_APPROVED: 'This request does not have enough approvals yet.',
  CHANGE_REQUEST_EXPIRED: 'This request has expired.',
  CHANGE_REQUEST_CONFLICT:
    'A variable changed since this was proposed. The proposal has to be revised and reviewed again.',
  REVIEWER_NOT_ELIGIBLE: 'One of the chosen people cannot review requests for this environment.',
  COMMENT_NOT_EDITABLE: 'This comment can no longer be changed.',
  COMMENT_LIMIT_REACHED: 'This request has reached its comment limit.',
  MENTION_NOT_ALLOWED: 'Only people who can see this request can be mentioned.',
  TEMPORARY_ACCESS_TOO_LONG: 'That is longer than temporary access may last here.',
  TEMPORARY_ACCESS_EXISTS: 'This person already holds that role on the environment.',
  TEMPORARY_ACCESS_NOT_ACTIVE: 'This access has already ended.',
  SHARE_NOT_AVAILABLE: 'This share is no longer available.',
  SHARE_RECIPIENT_REQUIRED: 'Choose an active member of this workspace as the recipient.',
  SHARE_CONFIRMATION_REQUIRED: 'Confirm that anyone holding the link can read the value.',
  SHARE_AUTHENTICATION_REQUIRED: 'Sign in to open this link.',
});
