# Approvals

How a change request collects decisions, who may decide, what a decision is bound to, and
where reviewers find their work. The lifecycle itself is in [change requests](change-requests.md).

## 1. How many approvals

`max(1, environment.requiredApprovals)`. A change request is never applied on its author's word
alone, so the floor is one even where the environment asks for none. The number is read again
when a decision is made and when the request is applied, so raising `requiredApprovals` on the
environment raises the bar for requests already open. Lowering it never lowers a request below
what it was created with.

A request for temporary access needs one approval.

## 2. Who may decide

| Kind                                | Reviewer needs                                                    |
| ----------------------------------- | ----------------------------------------------------------------- |
| `SECRET_CHANGE`, `SNAPSHOT_RESTORE` | `change_request:review` on the environment                        |
| `ACCESS_GRANT`                      | `access_policy:manage`, plus `environment:protect` when protected |
| `SECRET_ROTATION` (Phase 7)         | `change_request:review` on the environment                        |

Rules that hold for every kind:

1. **No self approval.** The requester cannot approve or reject their own request
   (`403 CHANGE_REQUEST_SELF_REVIEW`). The database refuses it too
   (`envvault_reject_self_approval`).
2. **One decision per reviewer and revision.** A second one answers
   `409 CHANGE_REQUEST_ALREADY_REVIEWED`; a unique index backs this.
3. **Decisions are records.** No column of a decision can be updated.
4. **Eligibility is checked twice.** When the decision is made, and again for every counted
   approval when the request is applied. An approval by someone who has since lost the
   permission, left the workspace or been suspended stops counting. If too few remain, the
   request goes back to `PENDING_REVIEW` and the lapse is audited as
   `change_request.approval_lapsed`.
5. **One rejection closes the request.**

## 3. Named reviewers

A request can name up to 10 reviewers. Each must be eligible when named
(`422 REVIEWER_NOT_ELIGIBLE`) and none can be the requester. Named reviewers are notified and
see the request under "Pending my review". Naming reviewers does not restrict who may decide:
anyone eligible can.

`GET .../environments/{e}/change-requests/reviewers?kind=` lists the people who could review a
request of that kind on that environment.

## 4. What an approval is bound to

Approve and reject carry `revision` and `proposalDigest`, the values the reviewer saw. The
service refuses a mismatch with `409 CHANGE_REQUEST_STALE`, and a trigger
(`change_approvals_current_revision`) refuses any decision row that does not name the current
revision and digest of its request. Approvals of an older revision are never counted.

The digest covers metadata and a hash of the ciphertext only. A reviewer who holds
`change_request:review` without `secret:read` approves the fact that a value changes, the key
it changes for, and the metadata, without ever seeing the value. Nothing in the approval route,
the request, or its notifications contains a value.

## 5. Roles and protected environments

`change_request:review` and `change_request:create` are not data plane permissions, so project
admins inherit them on protected environments, like in Phase 5C. What an admin cannot do
through role alone:

1. Approve their own request.
2. Apply a request on a protected environment. `change_request:apply` is a data plane
   permission and needs a direct grant on that environment (for example the Change applier
   role).
3. Write directly to an environment that asks for reviewers.

Applying needs a recent step up on a protected environment. Deciding does not.

## 6. Comments

Routes under `.../change-requests/{id}/comments`.

1. Anyone who can see the request can read and write comments. Nobody else can.
2. Bodies are plain text, at most 4000 characters, without control characters. They are stored
   and returned as text and rendered as text, never as HTML or Markdown.
3. Replies go one level deep.
4. A mention notifies the person only if they can already see the environment
   (`422 MENTION_NOT_ALLOWED` otherwise). At most 10 mentions per comment.
5. Only the author edits a comment. The author, or someone who can review the request, deletes
   it. A deleted comment keeps its place in the thread without its text.
6. Threads can be resolved and reopened by the author of the thread, the requester or a
   reviewer.
7. At most 500 comments per request (`COMMENT_LIMIT_REACHED`) and 30 per user per minute
   (`COMMENT_RATE_LIMIT`).
8. Edits and deletions are audited without the text.

**Comments are not encrypted and are not scanned.** Do not paste secret values into them. The
web form says so next to the field.

`GET .../change-requests/{id}/activity` merges decisions, state changes, reviewer changes and
comment events into one timeline.

## 7. Approval inbox

`GET /api/v1/workspaces/{w}/approvals` and the page **Workspace → Approvals**.

| View             | Shows                                              |
| ---------------- | -------------------------------------------------- |
| `pending_review` | Requests the caller can decide and has not decided |
| `requested`      | Requests the caller opened                         |
| `approved`       | Approved, waiting to be applied                    |
| `rejected`       | Rejected                                           |
| `expired`        | Expired                                            |
| `completed`      | Applied, failed, cancelled                         |
| `all`            | Everything the caller can see                      |

Filters: `projectId`, `q` (title, at most 100 characters). Pages hold at most 50 rows. The
inbox contains only environments the caller can see, so a request in a project the caller is
not part of is absent, not hidden. Pending integration approvals from Phase 5C are merged in
(the newest 200 per workspace) and link to the existing integration approvals page.
`pendingReview` in the response is the count behind the badge.

## 8. Notifications

See [notifications](notifications.md).

## Rotation requests (Phase 7)

A credential rotation that needs approval is a change request of kind `SECRET_ROTATION`. It
has no items and nothing to apply: the last required approval releases the rotation in the
same transaction and the request becomes `APPLIED`, which for this kind means approved and
released. `apply` is refused. The request's `rotation.rotationId` names the rotation it
releases, and is `null` for every other kind. Rejecting, cancelling or expiring the request cancels the
rotation. See [credential rotation](../security/credential-rotation.md#9-approval).

## Workspace key changes

A change of the key that protects a workspace is a change request of kind
`WORKSPACE_KEY_CHANGE`. It belongs to the workspace, so it has no project, no environment and
no items, and it is read and decided under `/workspaces/:workspaceId/change-requests`.

1. Proposing takes `workspace_key:manage` and a recent password confirmation. One may be open
   per workspace.
2. One approval by another holder of `workspace_key:manage` is required. The proposer's own
   decision is refused, as for every other kind.
3. When nobody else holds that permission, the server puts the request in delay mode: it
   waits 24 hours, every holder is alerted at once and reminded within the last hour, and
   it can be cancelled at any time. Someone who gains the permission meanwhile can approve
   early or reject.
4. Approval changes nothing by itself. A worker carries the change out and marks the request
   `APPLIED` in the transaction that writes it.

See [design/key-management.md](../design/key-management.md), section 9.
