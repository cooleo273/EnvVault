# Monitoring

Connection health and drift: what EnvVault can know about a provider, and how it says
when it cannot.

Related: [sync-engine.md](sync-engine.md), [automation.md](automation.md),
[notifications.md](notifications.md).

## 1. Provider capabilities

Providers differ, so each declares what it can do in
`packages/shared/src/domain/integration-providers.ts`, and the dashboard shows only that.

| Capability              | Vercel | GitHub Actions | Docker | Cloud runtimes |
| ----------------------- | ------ | -------------- | ------ | -------------- |
| Credential health check | Yes    | No             | No     | No             |
| Outbound sync           | Yes    | No             | No     | No             |
| Reconciliation          | Yes    | No             | No     | No             |
| Remote deletion         | Yes    | No             | No     | No             |
| Webhooks                | No     | No             | No     | No             |
| Environment mapping     | Yes    | No             | No     | No             |
| Runtime retrieval       | No     | Yes            | Yes    | Yes            |
| OIDC federation         | No     | Yes            | No     | No             |

A GitHub OIDC binding is a trust rule evaluated per workflow run: it holds no credential,
so nothing stays connected and nothing can expire. Docker and cloud runtimes are clients
using machine identities; EnvVault never reaches out to them. None of these show a
connected or healthy state, because that would be a claim with nothing behind it.

## 2. Health states

| State                  | Meaning                                                  |
| ---------------------- | -------------------------------------------------------- |
| `ACTIVE`               | The last check reached the account and linked project.   |
| `DEGRADED`             | Reachable, but something failed (a linked project gone). |
| `AUTH_EXPIRED`         | The provider refused the token.                          |
| `PERMISSION_DENIED`    | The token works but cannot reach the team or project.    |
| `PROVIDER_UNAVAILABLE` | The provider did not answer.                             |
| `DISABLED`             | Disabled here, so it is not checked.                     |
| `UNKNOWN`              | Not checked yet. A stored token proves nothing.          |

A connection migrated from 5B starts as `UNKNOWN` until its first check.

## 3. How checks run

A check makes two reads: the account, and the linked project if there is one. It reads
no variables, triggers no deployment and changes nothing.

Scheduled checks run every `INTEGRATION_HEALTH_CHECK_MINUTES`, at most five per worker
pass. A failing connection waits twice as long after each failure, up to 24 hours, so a
dead token is not polled every hour. Disabled connections are skipped. A check is moved
forward before it runs, so only one instance does it. A `HEALTH_CHECK` rule adds a
faster schedule for one connection, usually to notice recovery sooner.

Results are stored without provider messages: status, error code and latency. A failing
sync updates health too. A rate limit never marks a connection as failing, because it
says nothing about the token.

`GET .../integrations/{id}/health` returns the state and the last 20 checks.
`POST .../integrations/{id}/check` runs one now.

## 4. Drift

`POST .../mappings/{mappingId}/reconcile/preview` compares EnvVault with the provider.
It is a dry run that uses the same comparison as a sync, and changes nothing.

| Kind                  | Meaning                                                         |
| --------------------- | --------------------------------------------------------------- |
| `NO_DRIFT_DETECTED`   | Metadata agrees. **The value was not compared.**                |
| `STALE_VERSION`       | A newer EnvVault version has not been copied.                   |
| `NOT_SYNCED`          | In EnvVault, never copied.                                      |
| `MISSING_MANAGED`     | EnvVault wrote it and the provider no longer has it.            |
| `CHANGED_EXTERNALLY`  | The provider's `updatedAt` moved since EnvVault's last write.   |
| `UNMANAGED_CONFLICT`  | A provider variable with this key that EnvVault did not create. |
| `MAPPING_DISCREPANCY` | The provider variable also targets other environments.          |
| `ORPHANED_MANAGED`    | EnvVault manages it but the key left the environment.           |

A report's status is `NO_DRIFT_DETECTED`, `DRIFTED` or `TARGET_MISSING` (the provider
project or custom environment is gone).

### What drift cannot tell you

Vercel never returns values to EnvVault, and EnvVault never asks for them. So every
variable present on both sides reports `verification: VALUE_NOT_VERIFIABLE`. A change is
inferred from the provider's timestamp. **`NO_DRIFT_DETECTED` means the metadata agrees,
not that the values are equal.** An edit that left `updatedAt` unchanged would not show.

### Reconciling

Run from the report's `planHash` with `reconcile: true`. It is an ordinary job: it needs
step up, export permission and any approval, and it only touches variables EnvVault
manages. Variables EnvVault does not manage are counted in `unrelated` and never changed
or removed.

A `RECONCILIATION` rule runs the report on a schedule, stores a summary on the mapping
and tells its creator about drift. It never writes.
