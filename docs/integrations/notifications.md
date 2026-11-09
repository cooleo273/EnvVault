# Notifications

In app notifications for integration events.

Related: [sync-engine.md](sync-engine.md), [automation.md](automation.md).

## 1. Events

| Event                                | Category                | Who hears                                          |
| ------------------------------------ | ----------------------- | -------------------------------------------------- |
| `integration.connection_auth_failed` | Connection problems     | `integration:manage` holders                       |
| `integration.sync_failed`            | Failed synchronisations | Whoever started the job                            |
| `integration.repeated_failures`      | Failed synchronisations | Requester and `integration:manage` holders         |
| `integration.job_dead_lettered`      | Failed synchronisations | Requester and `integration:manage` holders         |
| `integration.approval_required`      | Approvals               | `change_request:review` holders on the environment |
| `integration.approval_granted`       | Approvals               | The requester                                      |
| `integration.approval_denied`        | Approvals               | The requester                                      |
| `integration.disabled`               | Connection problems     | `integration:manage` holders                       |
| `integration.reconciliation_failed`  | Failed synchronisations | The rule's creator                                 |
| `integration.drift_detected`         | Connection problems     | The rule's creator                                 |

## 2. Avoiding storms

Each notification has a deduplication key, unique per person. A repeat of the same key is
dropped by the database:

- Approval requests and dead letters: one per job.
- Failures: one per mapping per hour, however many jobs failed.
- A lost token: one per connection per hour, and only when the state changes.
- Repeated failures: one per rule per hour.

Retries do not notify. Only the end of a job does.

## 3. What they contain

Names, target labels and error codes. Never values, tokens or provider messages: text is
built from fixed strings, not from anything a provider returned.

Writing a notification can never fail the job it reports; a failure is logged and
dropped.

## 4. Preferences

`GET` and `PUT /v1/notifications/preferences`, and the Notifications page. Three
categories, each on by default.

## 5. Email

Not available. `EMAIL_PROVIDER` has no working value yet, so no email preference is
offered: it would promise something nothing delivers. Adding delivery needs a supported
provider configured deliberately.

## 6. API

| Route                               | Purpose                 |
| ----------------------------------- | ----------------------- |
| `GET /v1/notifications`             | Your notifications      |
| `POST /v1/notifications/{id}/read`  | Mark one read           |
| `POST /v1/notifications/read-all`   | Mark all read           |
| `GET /v1/notifications/preferences` | Your preferences        |
| `PUT /v1/notifications/preferences` | Change your preferences |

Each person sees only their own. The header bell still counts invitations only; open
the Notifications page for the rest.
