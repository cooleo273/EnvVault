# Automation rules

Rules run integrations without someone at the keyboard. They are opt in, and they never
widen what anyone can do.

Related: [sync-engine.md](sync-engine.md), [monitoring.md](monitoring.md),
[../authorization.md](../authorization.md#13-phase-5c-integration-automation).

## 1. Principles

- **Manual sync stays the default.** A rule is created off. Nothing runs until someone
  turns it on.
- **A rule is a standing request, not a grant.** Creating one needs the access a run
  needs, and every run is authorized again as the rule's creator at that moment. If they
  lose access, the run is refused and the rule pauses.
- **Automation never overwrites a conflict.** It never overwrites a variable changed
  outside EnvVault, and never removes a variable. Those need a person.

## 2. Triggers

| Trigger          | Runs                                                   | Writes to the provider |
| ---------------- | ------------------------------------------------------ | ---------------------- |
| `MANUAL`         | When someone chooses Run now                           | Yes                    |
| `SCHEDULE`       | Every `intervalMinutes`                                | Yes                    |
| `SECRET_UPDATE`  | When new versions are waiting, checked every 5 minutes | Yes                    |
| `RECONCILIATION` | Every `intervalMinutes`                                | No, it reports drift   |
| `HEALTH_CHECK`   | Every `intervalMinutes`                                | No, it reads the token |

Intervals run from 15 minutes to 30 days. Everything is stored in UTC and shown with an
explicit UTC label.

`SECRET_UPDATE` looks at what is pending rather than listening for an event. A missed
tick or a restart costs a delay, not a lost update. A set of pending versions runs once,
so a conflict that keeps a variable pending does not repeat a job every five minutes.

"Approved secret updates" means updates that reached the environment: protected
environments do not yet enforce change requests (Phase 6), so there is no separate
approved state to wait for.

## 3. Protected targets

A run needs a reviewer when its target is sensitive:

| Started by | Protected environment or Production target                                      |
| ---------- | ------------------------------------------------------------------------------- |
| A rule     | Always, at least one reviewer, unless a policy covers the rule                  |
| A person   | Always, at least one reviewer, in addition to step up and explicit confirmation |

The environment's `requiredApprovals` can increase the reviewer count. A value of zero
still requires one independent reviewer for a protected environment or Production target.
An approved automation policy cannot bypass review of a manual sync.
Manually retrying a rule's job also needs a fresh review on a sensitive target.

The gate is evaluated when the job runs, not when it is created.

### Approvals

The worker computes the plan, and if anything would change it parks the job as
`AWAITING_APPROVAL` with an approval showing key names and counts. A run with nothing to
do needs no approval. The approval:

- covers one integration, target and plan hash, so a different version or an added key
  cancels the run instead of using it;
- cannot be decided by the requester, or by the rule's creator or last editor, in the API
  and by a database trigger;
- needs `change_request:review` on the environment, and step up to approve;
- expires after 24 hours, and the job is cancelled with it;
- is checked again at execution, including that each reviewer still holds the permission.

### Automation policies

A policy lets one rule run without asking each time. Request it on the rule; a reviewer
approves it under the same rules, and it lasts 90 days. It is bound by a hash of the rule,
integration, mapping, environment, target, trigger and interval.

**Any edit clears it**, so a privileged user cannot change an approved rule into a
different one and keep the approval. Disabling and enabling a rule is an edit too.

Reviewers are not rechecked for a policy at each run, unlike a single run's approval: a
policy is a standing decision that lasts until it expires or the rule changes. Removing a
reviewer does not revoke the policies they approved. Delete or edit the rule to end one
early.

## 4. Failure policy

After three failures in a row, `PAUSE_RULE` (the default) pauses the rule and
`KEEP_ENABLED` keeps it running. Either way people are told, once an hour at most. Any
edit, including turning it back on, clears the pause and the count.

## 5. Schedule handling

A due rule is claimed with `SKIP LOCKED` and its next evaluation moved forward in the
same transaction that queues the job, so a crash leaves either the rule due or the job
queued. The job's idempotency key includes the slot, so a second scheduler cannot queue
it again. A slot that arrives while the mapping is busy is skipped, not queued behind it.
Missed slots are not caught up: after downtime a rule runs once.

## 6. API

Under `/v1/workspaces/{ws}/projects/{project}/integrations`:

| Route                                      | Needs                                               |
| ------------------------------------------ | --------------------------------------------------- |
| `GET automation-rules`, `GET .../{ruleId}` | `integration:read`                                  |
| `POST automation-rules`                    | `integration:manage`, the run's access, step up     |
| `PATCH .../{ruleId}`                       | `integration:manage`, step up                       |
| `DELETE .../{ruleId}`                      | `integration:manage`                                |
| `POST .../{ruleId}/run`                    | `integration:manage`, the run's access, step up     |
| `POST .../{ruleId}/policy-request`         | `integration:manage`, step up                       |
| `GET approvals`, `GET approvals/{id}`      | `integration:read`, or review on the environment    |
| `POST approvals/{id}/approve`              | `change_request:review` on the environment, step up |
| `POST approvals/{id}/deny`                 | `change_request:review` on the environment          |
| `POST approvals/{id}/cancel`               | `integration:manage`                                |

## 7. Limitations

- Intervals only: no calendar schedules.
- Only Vercel can run rules, because it is the only provider with outbound sync.
- Approvals are a gate for integrations. Broader change management is Phase 6.
- A rule belongs to its creator. If they leave, it stops; there is no transfer.
