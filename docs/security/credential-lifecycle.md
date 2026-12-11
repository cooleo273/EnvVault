# Credential lifecycle

What EnvVault knows about the life of a credential, where that knowledge comes from, and how
it is shown. Rotation itself is in [credential rotation](credential-rotation.md), alerts are in
[security monitoring](security-monitoring.md), and what to do when a rotation stops halfway is
in [rotation recovery](rotation-recovery.md).

## 1. What a lifecycle policy is

A secret has no lifecycle until someone gives it a policy. The policy is one row
(`secret_rotation_policies`, one per secret) that records what people know and want:

| Field                       | Meaning                                                                 |
| --------------------------- | ----------------------------------------------------------------------- |
| `category`                  | What kind of credential this is (API key, database password and so on)  |
| `ownerUserId`, `ownerTeam`  | Who answers for it                                                      |
| `expiresAt`, `expirySource` | When the credential itself ends, and who said so (`MANUAL`, `PROVIDER`) |
| `rotationIntervalDays`      | How often it should be replaced                                         |
| `warningDays`               | How many days before expiry to warn                                     |
| `graceHours`                | How long the previous credential stays valid after a rotation           |
| `requireApproval`           | Whether every rotation waits for a reviewer                             |
| `autoRotate`                | Whether the schedule may start rotations by itself                      |
| `mode`, `provider`          | `MANUAL` (a person supplies the replacement) or `MANAGED` by a provider |
| `notifyUserIds`             | Up to 10 further people who are told                                    |
| `syncMappingIds`            | Deployment targets a rotation synchronises afterwards                   |

A policy never contains a value. The replacement a person supplies for a manual rotation is
encrypted on arrival and is not part of the policy.

## 2. Status

A credential's status is two things joined together.

**Health** is calculated on every read from the recorded expiry and the current time. Nothing
is stored, so it cannot go stale and does not depend on a background job:

| Health          | When                                                         |
| --------------- | ------------------------------------------------------------ |
| `UNKNOWN`       | No expiry is recorded                                        |
| `ACTIVE`        | The expiry is further away than the widest warning threshold |
| `EXPIRING_SOON` | The expiry is within the widest warning threshold            |
| `EXPIRED`       | The recorded expiry has passed                               |

**Workflow** comes from the credential's rotations, which are stored:

| Workflow            | When                                                                |
| ------------------- | ------------------------------------------------------------------- |
| `ROTATION_PENDING`  | A rotation waits for approval                                       |
| `ROTATING`          | A rotation is queued, running, waiting or scheduled to retry        |
| `VALIDATION_FAILED` | The latest finished rotation failed because its replacement was bad |
| `ROTATION_FAILED`   | The latest finished rotation failed, or one needs a manual check    |
| `REVOKED`           | The policy records the credential as revoked                        |

The status shown is the workflow state when there is one and the health otherwise. The same
rule exists twice, in `packages/shared/src/domain/lifecycle.ts` for clients and as SQL in
`LifecycleRepository` for filtering and counting, and a database test compares the two for
every combination.

### Unknown stays unknown

EnvVault does not guess an expiry. It never derives one from the date a secret was created,
from its last change or from the rotation interval. A credential without a recorded expiry is
`UNKNOWN` however old the record is, and it produces no expiry warning. An expiry enters the
policy in two ways only:

1. A person types it (`expirySource: MANUAL`).
2. A rotation provider reports it for a credential it issued (`expirySource: PROVIDER`).

An elapsed rotation interval is a separate fact, `rotationDue`. It means the policy asks for a
rotation. It is not evidence that the credential stopped working, so it never becomes
`EXPIRED`.

## 3. Inheritance

Three values can come from somewhere other than the policy. The API returns the result and its
source in `policy.effective`, so nothing is inherited silently.

| Value             | Order                                                                   |
| ----------------- | ----------------------------------------------------------------------- |
| Warning days      | The policy, then the environment's defaults, then 30, 14, 7 and 1       |
| Rotation interval | The policy, then the environment's defaults, then none                  |
| Approval          | Required if the policy, the environment's defaults or the environment's |
|                   | reviewer count asks for it. No source can switch it off for another     |

Environment defaults are set with `PUT .../environments/{id}/lifecycle/defaults`. Changing the
default interval reschedules the policies that inherit it.

## 4. Expiry warnings

The lifecycle worker checks policies with a recorded expiry on each pass.

1. When a threshold is reached, one alert of type `credential.expiring` is raised and one
   notification is sent to the owner, the listed recipients and the last editor of the policy.
2. Each threshold is announced once per expiry date. The thresholds already announced are
   stored on the policy and cleared when the expiry date changes.
3. Thresholds that passed while the worker was not running are announced together, as the
   narrowest of them.
4. When the date passes, one alert of type `credential.expired` is raised, once per date.

Severity follows the threshold: one day or less is `HIGH`, up to seven days is `MEDIUM`, wider
is `LOW`.

## 5. Verification

`POST .../secrets/{id}/lifecycle/verify` asks the provider whether the stored credential works.
The result is one of `VALID`, `INVALID`, `EXPIRED`, `INSUFFICIENT_SCOPE`, `UNVERIFIABLE` and
`ERROR`.

`VALID` is recorded only when a check ran and succeeded. A manual credential has no provider to
ask, so its result is `UNVERIFIABLE`, which means nobody checked, not that it is fine. The call
needs `secret:rotate`, a password confirmation on a protected environment when a check exists,
and returns no value.

## 6. Who may do what

| Action                                 | Requires                                         |
| -------------------------------------- | ------------------------------------------------ |
| See status and policy                  | `secret:list` on the environment                 |
| Create, change, delete, pause a policy | `rotation_policy:manage` on the project          |
| Turn on automatic rotation             | The above and `secret:rotate` on the environment |
| Set environment defaults               | `rotation_policy:manage` on the project          |
| Verify                                 | `secret:rotate` on the environment               |

Owners and recipients must be active members of the workspace. Synchronisation targets must be
mappings of the same environment. The workspace list and summary cover only environments in
which the caller holds `secret:list`, so no count hints at a hidden environment.

## 7. Pages

| Page                 | Path                                                                    |
| -------------------- | ----------------------------------------------------------------------- |
| Lifecycle dashboard  | `/workspaces/{ws}/security/lifecycle`                                   |
| Credential lifecycle | `/workspaces/{ws}/projects/{p}/environments/{e}/lifecycle/{secretId}`   |
| Rotation details     | `/workspaces/{ws}/projects/{p}/environments/{e}/rotations/{rotationId}` |
| Security monitoring  | `/workspaces/{ws}/security/monitoring`                                  |

## 8. Configuration

| Variable                        | Default | Meaning                                                          |
| ------------------------------- | ------- | ---------------------------------------------------------------- |
| `LIFECYCLE_WORKER_POLL_SECONDS` | `15`    | Seconds between worker passes. `0` turns the worker off          |
| `LIFECYCLE_WORKER_CONCURRENCY`  | `2`     | Rotations one API instance runs at a time                        |
| `ROTATION_RATE_LIMIT`           | `20`    | Rotation requests, retries and cancellations per user and minute |

With the worker off, status stays correct because it is calculated on read. Queued rotations,
warnings, detection and escalation wait until a worker runs.

## 9. Limits

1. An expiry typed by a person is only as right as that person. EnvVault cannot check it.
2. Health describes the recorded date. A credential revoked at its issuer still shows `ACTIVE`
   until someone verifies it or records the revocation.
3. Finished rotations and resolved alerts are removed after 365 days.
