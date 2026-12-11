# Security monitoring

How EnvVault turns its audit log and its rotation history into alerts, who sees them and what
they do and do not mean. Credential status is in [credential lifecycle](credential-lifecycle.md).

## 1. Two kinds of alert

| Kind     | Meaning                                                      | Examples                                        |
| -------- | ------------------------------------------------------------ | ----------------------------------------------- |
| `EVENT`  | Something that did happen                                    | A rotation failed, an expiry date passed        |
| `SIGNAL` | A count crossed a threshold. A reason to look, not a finding | 15 refused requests by one person in 15 minutes |

The difference is kept everywhere: in the data, in the API and in the wording. A signal says
how many events were counted in which window and nothing more. It does not say that anyone did
something wrong.

**No alert acts by itself.** Nothing in this module revokes a credential, removes access,
blocks a person or rotates a secret because a threshold was crossed. An alert is for a person
to read.

## 2. Alert types

| Type                              | Kind   | Raised when                                                                            |
| --------------------------------- | ------ | -------------------------------------------------------------------------------------- |
| `credential.expiring`             | EVENT  | A warning threshold before a recorded expiry is reached                                |
| `credential.expired`              | EVENT  | A recorded expiry passed                                                               |
| `rotation.failed`                 | EVENT  | A rotation failed, or a scheduled one could not start                                  |
| `rotation.validation_failed`      | EVENT  | A replacement was rejected by its provider                                             |
| `rotation.revocation_failed`      | EVENT  | The previous credential could not be revoked                                           |
| `rotation.sync_incomplete`        | EVENT  | A rotated value did not reach every listed target                                      |
| `rotation.needs_attention`        | EVENT  | The provider's state is unknown after a rotation step                                  |
| `access.excessive_reveals`        | SIGNAL | Many values revealed by one person in one environment                                  |
| `access.repeated_denials`         | SIGNAL | Many refused requests by one person                                                    |
| `access.large_exports`            | SIGNAL | Repeated exports of one environment by one person                                      |
| `auth.repeated_failures`          | SIGNAL | Repeated failed password confirmations or rate limit hits                              |
| `machine.token_failures`          | SIGNAL | Repeated failures of one machine identity                                              |
| `permissions.rapid_changes`       | SIGNAL | Many role, membership or grant changes by one person                                   |
| `environment.protection_changed`  | SIGNAL | Protection of an environment was removed or changed                                    |
| `integration.repeated_failures`   | SIGNAL | Repeated refused or recovered synchronisations                                         |
| `encryption.provider_unavailable` | EVENT  | The key provider did not answer 3 reads or writes of a workspace in 5 minutes (HIGH)   |
| `encryption.key_access_denied`    | EVENT  | The key provider refused access to a workspace key (CRITICAL, on the first refusal)    |
| `encryption.key_change_pending`   | EVENT  | A key change that nobody else could decide is waiting out its 24 hour delay (CRITICAL) |

## 3. Detection rules

Each signal comes from one built in rule that counts audit events of one actor in a bounded
window, per environment where the events carry one.

| Rule                             | Threshold | Window     | Severity |
| -------------------------------- | --------- | ---------- | -------- |
| `access.excessive_reveals`       | 30        | 10 minutes | MEDIUM   |
| `access.repeated_denials`        | 15        | 15 minutes | MEDIUM   |
| `access.large_exports`           | 5         | 60 minutes | HIGH     |
| `auth.repeated_failures`         | 5         | 15 minutes | HIGH     |
| `machine.token_failures`         | 10        | 15 minutes | HIGH     |
| `permissions.rapid_changes`      | 10        | 30 minutes | MEDIUM   |
| `environment.protection_changed` | 1         | 60 minutes | HIGH     |
| `integration.repeated_failures`  | 5         | 60 minutes | LOW      |

A workspace can change the threshold (1 to 10000), the window (1 to 1440 minutes) and the
severity of a rule, or turn it off, with `PUT /workspaces/{id}/security/rules/{key}`. The set
of rules and the audit actions each one counts are fixed in code
(`packages/shared/src/domain/lifecycle.ts`), so a workspace cannot point a rule at arbitrary
data. The list shows which rules were customized.

Rules are evaluated on every pass of the lifecycle worker, at most 100 actor groups per rule
and pass. The defaults are starting points, not calibrated values: a team that deploys often
will cross `permissions.rapid_changes` during ordinary onboarding, and should raise it.

## 4. No floods

An alert has a dedupe key and a unique index on workspace and key.

1. A signal's key contains the rule, the actor, the environment and the window the latest event
   falls in. However often the rule is evaluated, one window produces one alert.
2. An event's key contains what it is about, for example the rotation or the expiry date and
   threshold. A repeat adds to `occurrences` and `lastSeenAt` on the existing alert.
3. A resolved alert is not reopened by a repeat with the same key.
4. Notifications carry their own dedupe keys, so a person is told once per alert.

## 5. What an alert contains

`detail` has exactly these fields: `count`, `threshold`, `windowMinutes`, `secretKey`,
`errorCode`, `daysLeft` and `serviceIdentityId`. An alert also links to the project,
environment, secret, rotation and person it concerns.

It never contains a secret value, a token, a request body, a provider response or an address.
A database constraint requires `detail` to be a flat JSON object, and the API schema has no
other field to put anything in.

## 6. Who sees and who acts

| Action                               | Requires on the workspace                |
| ------------------------------------ | ---------------------------------------- |
| List and read alerts, summary, rules | `audit:read`                             |
| Acknowledge, resolve, assign         | `audit:read` and `security_alert:manage` |
| Change a detection rule              | `audit:read` and `security_alert:manage` |

`security_alert:manage` is a new permission held by the workspace Owner and Admin roles. No
other built in role received it.

`audit:read` already opens the workspace's whole audit log, so alerts and the daily counts are
workspace wide for whoever holds it. Two things are narrower: the count of failed rotations in
the summary covers only environments the caller can see, and the open alert count on the
lifecycle dashboard is zero for a caller without `audit:read`.

An alert outside the caller's workspace answers `404`. The person an alert is about is not
notified through it.

## 7. Working an alert

`OPEN` to `ACKNOWLEDGED` to `RESOLVED`, or straight to `RESOLVED`. A database trigger refuses
every other move, and `resolved_at` and `acknowledged_at` are required by constraints.

1. Acknowledging records who looked and when.
2. Assigning names one active workspace member, who is notified.
3. Resolving is final. Every change is audited as `security_alert.updated`.

An alert of severity `MEDIUM` or higher that stays `OPEN` for 24 hours is announced once more
to the alert managers and its assignee (`security.alert_escalated`). A lifecycle policy can set
its own number of hours for alerts about its secret.

## 8. Notifications

Alerts and lifecycle events use the notification system of Phase 5C. Two preference
categories were added, `credential_lifecycle` and `security_alerts`, and each person can mute
either. Delivery is inside the app only; there is no email or chat delivery.

| Type                                                   | Sent to                                                     |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| `credential.expiring`                                  | Owner, listed recipients, last editor of the policy         |
| `credential.expired`                                   | The same                                                    |
| `rotation.approval_required`                           | Named reviewers, or everyone who can review the environment |
| `rotation.started`                                     | Owner and listed recipients, not the requester              |
| `rotation.completed`                                   | Requester, owner, listed recipients                         |
| `rotation.failed` and the three specific failure types | The same                                                    |
| `security.alert`                                       | Alert managers, plus the people the alert names             |
| `security.alert_assigned`                              | The assignee                                                |
| `security.alert_escalated`                             | Alert managers and the assignee                             |

## 9. Summary page data

`GET /workspaces/{id}/security/summary?days=7` returns counts per day for refused requests,
reveals, exports and failed rotations, and alert counts by status and severity. Every number is
a count of stored audit events, rotations or alerts. Nothing is estimated, and a day without
events is absent, not zero filled.

## 10. Limits

1. Detection runs on the worker's poll, so a signal appears up to one interval after the
   events. It is not a realtime intrusion detection system.
2. Rules count events per actor. Activity spread over several accounts is not correlated.
3. Sign in failures happen at Neon Auth and are not in EnvVault's audit log. The
   `auth.repeated_failures` rule sees failed password confirmations and rate limit hits only.
4. Thresholds are per workspace, not per project or environment.
5. Resolved alerts are removed after 365 days. The audit events they were built from follow
   the audit retention settings.

Alerts whose type starts with `encryption.` are about the workspace key. They go to the
holders of `workspace_key:manage`, the people who can change that key, and not to
`security_alert:manage`.
