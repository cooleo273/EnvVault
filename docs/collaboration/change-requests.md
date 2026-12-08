# Change requests

A change request is a proposal to change an environment that someone else reviews before it
takes effect. One system carries every kind of reviewed change: secret changes, snapshot
restores and requests for temporary access. Integration approvals from Phase 5C keep their own
records and appear next to change requests in the [approval inbox](approvals.md).

Code: `apps/api/src/collaboration/`, repository
`packages/database/src/repositories/collaboration.repository.ts`, shared contract
`packages/shared/src/schemas/collaboration.ts` and `packages/shared/src/domain/change-request.ts`,
tables `change_requests`, `change_request_items`, `change_approvals`, `change_request_reviewers`
and `change_request_comments`.

## 1. Kinds

| Kind               | Proposes                                                                        | Created through                             |
| ------------------ | ------------------------------------------------------------------------------- | ------------------------------------------- |
| `SECRET_CHANGE`    | Up to 50 items: `CREATE`, `UPDATE`, `DELETE`, `RESTORE`, `ROLLBACK`, `METADATA` | `POST .../environments/{e}/change-requests` |
| `SNAPSHOT_RESTORE` | Restoring the environment to one snapshot                                       | the same route                              |
| `ACCESS_GRANT`     | Temporary access for the requester                                              | `POST .../temporary-access/requests`        |

The general route refuses `ACCESS_GRANT`, so an access request can only be made for oneself
through the temporary access route. See [temporary access](temporary-access.md).

Changing protection settings and protected sync configuration are not change request kinds.
Protection changes keep their existing guard (`environment:protect` plus step up) and protected
syncs keep the Phase 5C integration approvals.

## 2. States

| State            | Meaning                                                                |
| ---------------- | ---------------------------------------------------------------------- |
| `DRAFT`          | Saved, not yet submitted                                               |
| `PENDING_REVIEW` | Waiting for decisions                                                  |
| `APPROVED`       | Enough eligible approvals for the current revision                     |
| `REJECTED`       | A reviewer rejected it. Final                                          |
| `CANCELLED`      | The requester (or someone who can review) withdrew it. Final           |
| `EXPIRED`        | Nobody finished it before `expiresAt`. Final                           |
| `EXECUTING`      | Being applied                                                          |
| `APPLIED`        | Every item took effect. Final                                          |
| `FAILED`         | Applying stopped with an error. Final                                  |
| `CONFLICTED`     | The environment changed since the proposal was written. Can be revised |

Allowed moves, enforced in two places (the service, through `canTransitionChangeRequest`, and
the `change_requests_status_transition` trigger):

| From             | To                                                                  |
| ---------------- | ------------------------------------------------------------------- |
| `DRAFT`          | `PENDING_REVIEW`, `CANCELLED`, `EXPIRED`                            |
| `PENDING_REVIEW` | `APPROVED`, `REJECTED`, `CANCELLED`, `EXPIRED`, `DRAFT`             |
| `APPROVED`       | `EXECUTING`, `PENDING_REVIEW`, `CANCELLED`, `EXPIRED`, `CONFLICTED` |
| `EXECUTING`      | `APPLIED`, `FAILED`, `CONFLICTED`                                   |
| `CONFLICTED`     | `PENDING_REVIEW`, `CANCELLED`, `EXPIRED`                            |

Anything absent from the table is refused with `CHANGE_REQUEST_INVALID_STATE`. A finished
request is never reopened and an applied one never runs twice.

Phase 5C stored one state named `OPEN`. The migration renames it to `PENDING_REVIEW`; no row
changes state.

## 3. What a request stores

1. Proposed values are encrypted on arrival with the workspace key, exactly like a secret
   version, and are bound to the item by its id. They never appear in a response, an audit
   event, a notification or a log.
2. `summary` holds counts and key names for display. `payload` holds the parameters of a
   snapshot restore or an access request. Neither holds a value.
3. `revision` starts at 1 and increases every time the proposal changes.
4. `proposalDigest` is a SHA-256 over the canonical proposal: kind, environment, and for every
   item its operation, target, key, metadata, expected revision and a hash of the ciphertext.
   No plaintext goes into it.

## 4. Editing

The requester can change a request while it is `DRAFT`, `PENDING_REVIEW`, `APPROVED` or
`CONFLICTED`. Changing the items or the snapshot parameters creates a new revision and a new
digest, discards the approvals of the old revision, and moves the request back to
`PENDING_REVIEW`. Changing only the title or description does not.

`UPDATE`, `DELETE` and `METADATA` items carry `expectedRevision`, the revision of the variable
the author looked at. A proposal that names a variable in another environment, a deleted
variable, or a taken key is refused at creation.

## 5. Direct writes on reviewed environments

When an environment is protected and asks for at least one approval (`requiredApprovals > 0`),
direct writes are closed: create, update, delete, restore, rollback, bulk operations, import
and snapshot restore answer `409 CHANGE_REQUEST_REQUIRED`. The role of the caller does not
change this. An owner or project admin goes through a request like everyone else.

Unprotected environments, and protected ones with `requiredApprovals` set to 0, keep their
direct write path. A change request can still be opened on them and then needs one approval.

## 6. Applying

`POST .../change-requests/{id}/apply` with the revision and digest the caller read.

1. In one locked transaction the executor rechecks the state, the expiry, the revision and
   digest, the caller's permission to apply, and that enough approvals are still eligible (see
   [approvals](approvals.md)). If approvals lapsed the request returns to `PENDING_REVIEW`.
2. On a protected environment the caller needs a recent step up.
3. The request moves to `EXECUTING`.
4. The digest is recomputed from the stored items. A mismatch fails the request.
5. Every item is applied through the existing secret services, so validation, version history
   and audit events are the same as for a direct write. All items and the move to `APPLIED`
   commit in one transaction: either every item lands or none does.
6. A variable whose revision no longer matches `expectedRevision`, a key that was taken in the
   meantime, or a missing target makes the request `CONFLICTED` and changes nothing.
7. Any other error makes it `FAILED` and changes nothing.

The route answers `200` with the request in `APPLIED`, `CONFLICTED` or `FAILED`. Read `status`
and `outcome`. A second apply of the same request is refused, so a double submit cannot apply
twice.

A snapshot restore reuses the Phase 3D restore, which commits on its own. If the process dies
between that commit and recording `APPLIED`, the sweep marks the request `FAILED` after 15
minutes although the restore happened. The audit trail shows `environment.snapshot_restored`
in that case. This is listed under known limitations.

## 7. Expiry and housekeeping

Requests expire after `expiresInDays` (default 14, at most 30). Expiry is checked on every
action, so an expired request cannot be approved or applied even before the sweep runs. The
sweep (`COLLABORATION_SWEEP_SECONDS`, default 30, 0 disables the timer) marks expired requests,
fails requests stuck in `EXECUTING` for more than 15 minutes, and notifies the people concerned.

## 8. Comments

Anyone who can see a request can comment on it. See [approvals](approvals.md) section 6.

## 9. Audit events

`change_request.created`, `.submitted`, `.updated`, `.revised`, `.reviewers_changed`,
`.approved`, `.rejected`, `.review_denied`, `.approval_lapsed`, `.cancelled`, `.expired`,
`.execution_started`, `.applied`, `.conflicted`, `.failed`, `.commented`, `.comment_edited`,
`.comment_deleted`, `.comment_resolved`, `.comment_reopened`. Metadata holds ids, counts, key
names, the revision and the digest. It never holds a value or a comment body.

## 10. Errors

| Code                              | Status | When                                                    |
| --------------------------------- | ------ | ------------------------------------------------------- |
| `CHANGE_REQUEST_REQUIRED`         | 409    | Direct write on an environment that asks for reviewers  |
| `CHANGE_REQUEST_NOT_EDITABLE`     | 409    | Editing a request in a state that does not allow it     |
| `CHANGE_REQUEST_INVALID_STATE`    | 409    | The action does not fit the current state               |
| `CHANGE_REQUEST_SELF_REVIEW`      | 403    | The requester tried to decide their own request         |
| `CHANGE_REQUEST_ALREADY_REVIEWED` | 409    | A second decision by one reviewer on one revision       |
| `CHANGE_REQUEST_STALE`            | 409    | The revision or digest sent is not the current proposal |
| `CHANGE_REQUEST_NOT_APPROVED`     | 409    | Applying without enough eligible approvals              |
| `CHANGE_REQUEST_EXPIRED`          | 409    | Acting on an expired request                            |
| `CHANGE_REQUEST_CONFLICT`         | 409    | A proposal that cannot apply to the current state       |
| `REVIEWER_NOT_ELIGIBLE`           | 422    | Naming a reviewer who cannot review this environment    |
| `COMMENT_NOT_EDITABLE`            | 409    | Changing a comment that was deleted                     |
| `COMMENT_LIMIT_REACHED`           | 409    | More than 500 comments on one request                   |
| `MENTION_NOT_ALLOWED`             | 422    | Mentioning someone who cannot see the environment       |

A request the caller cannot see answers `404`, the same as one that does not exist.
