# Collaboration notifications

Phase 6 adds notification types to the notification center built in Phase 5C. The bell, the
list, read and unread state, and preferences are the same system; nothing is delivered outside
the product. **There is no email, chat or webhook delivery.**

Code: `apps/api/src/notifications/notifications.service.ts`,
`packages/shared/src/schemas/notifications.ts`.

## 1. Types

| Type                              | Sent to                                      | Category           |
| --------------------------------- | -------------------------------------------- | ------------------ |
| `change_request.review_assigned`  | Reviewers named on a request                 | `change_requests`  |
| `change_request.review_requested` | Everyone eligible, when no reviewer is named | `change_requests`  |
| `change_request.approved`         | The requester                                | `change_requests`  |
| `change_request.rejected`         | The requester                                | `change_requests`  |
| `change_request.expired`          | The requester                                | `change_requests`  |
| `change_request.applied`          | The requester and the approvers              | `change_requests`  |
| `change_request.failed`           | The requester and the approvers              | `change_requests`  |
| `change_request.conflicted`       | The requester and the approvers              | `change_requests`  |
| `change_request.mentioned`        | The person mentioned in a comment            | `change_requests`  |
| `change_request.commented`        | The requester and the author replied to      | `change_requests`  |
| `temporary_access.granted`        | The holder                                   | `temporary_access` |
| `temporary_access.expiring`       | The holder, one hour before the end          | `temporary_access` |
| `temporary_access.revoked`        | The holder                                   | `temporary_access` |
| `temporary_access.expired`        | The holder                                   | `temporary_access` |
| `secret_share.created`            | The named recipient                          | `secret_sharing`   |
| `secret_share.retrieved`          | The creator                                  | `secret_sharing`   |
| `secret_share.expired`            | The creator                                  | `secret_sharing`   |

The person who caused an event is not notified about it.

Phase 7 adds twelve types in the categories `credential_lifecycle` and `security_alerts`.
They are listed in [security monitoring](../security/security-monitoring.md#8-notifications).

## 2. Content

A notification holds a title, a short body and a link. It never holds a secret value, a share
token, or the text of a comment. Titles name the request, environment or key.

## 3. Deduplication

Each notification carries a deduplication key (for example `cr:{id}:{type}:{revision}` or
`ta:{id}:granted`) with a unique index per recipient. A retried request, a repeated sweep or
two API instances produce one notification.

## 4. Preferences

`GET` and `PUT /api/v1/notifications/preferences`. The three new categories
(`change_requests`, `temporary_access`, `secret_sharing`) can be switched off per user like
the Phase 5C ones. Switching a category off stops new notifications of that category; it does
not change who can review or what is audited.

## 5. Links

Links are built by the server from ids and are always relative paths inside the web app. The
web app renders anything else as plain text:

| Subject          | Link                                                   |
| ---------------- | ------------------------------------------------------ |
| Change request   | `/workspaces/{w}/projects/{p}/change-requests/{id}`    |
| Inbox            | `/workspaces/{w}/approvals`                            |
| Temporary access | `/workspaces/{w}/temporary-access`                     |
| Received share   | `/shares`                                              |
| Created share    | `/workspaces/{w}/projects/{p}/environments/{e}/shares` |

Following a link gives no access. The page behind it runs the normal authorization checks, so
a notification that outlived someone's access leads to a not found page.

## 6. Read state

Unchanged from Phase 5C: `POST /notifications/{id}/read`, `POST /notifications/read-all`, and
`unread` on the list response drives the badge.
