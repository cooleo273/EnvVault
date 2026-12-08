# Credential rotation

How EnvVault replaces a credential: the steps, what each one guarantees, the provider
framework, approvals, scheduling and synchronisation. Status and policies are in
[credential lifecycle](credential-lifecycle.md). Failures are in
[rotation recovery](rotation-recovery.md).

## 1. Two things called rotation

| Name                | What changes                                              | Where                                                     |
| ------------------- | --------------------------------------------------------- | --------------------------------------------------------- |
| Key rotation        | The wrapping key that protects data keys. No secret value | `pnpm ops keys:*`, [key management](../key-management.md) |
| Credential rotation | The secret value itself, and the credential at its issuer | This document                                             |

They do not touch each other. Rotating the wrapping key creates no secret version, no rotation
record and no lifecycle date. A credential rotation writes one new secret version with the
existing envelope encryption and does not change any key. One connection exists: a replacement
that is staged for a rotation in progress is encrypted under the key version of that moment, so
`keys:retire` refuses to retire a key version while such a replacement exists.

## 2. Modes

**Manual.** A person obtains the replacement from the issuer and supplies it. EnvVault encrypts
it on arrival, stores it as the next version and synchronises targets. Nothing is created,
checked or revoked at the issuer, so the validation result is `UNVERIFIABLE` and the previous
credential stays valid until the person ends it.

**Managed.** A provider adapter creates the replacement, validates it, activates it and revokes
the previous one. The replacement is never shown to anyone as part of the rotation.

## 3. Steps

A provider and PostgreSQL cannot commit together. A rotation is therefore a sequence of steps,
each recorded before the next begins:

| Step        | What happens                                                                     |
| ----------- | -------------------------------------------------------------------------------- |
| `AUTHORIZE` | The requester's access, the approval, the policy and the provider are read again |
| `CREATE`    | The provider issues the replacement. It is encrypted and staged on the rotation  |
| `VALIDATE`  | The provider checks the replacement                                              |
| `STORE`     | The staged envelope becomes the secret's new version, in one transaction         |
| `SYNC`      | The listed deployment targets are synchronised                                   |
| `ACTIVATE`  | The provider makes the replacement the primary credential                        |
| `REVOKE`    | The previous credential is ended, after the grace period                         |
| `COMPLETE`  |                                                                                  |

Guarantees that follow from the order:

1. **The old credential is revoked last.** Revocation runs only after the replacement was
   reported `VALID` by the provider, stored, delivered to every listed target and activated.
   Any failure before that leaves the previous credential untouched.
2. **A replacement that fails validation is never stored.** The secret keeps its current
   version. Where the provider supports it, the rejected replacement is revoked.
3. **A replacement nobody could verify does not lead to revocation.** If validation did not
   return `VALID`, the previous credential is kept and the rotation ends `PARTIAL`.
4. **Storing is atomic.** The new version, the cleared staging columns, the policy's dates and
   the `secret.rotated` audit event commit together, guarded by the secret's revision. If the
   secret changed in the meantime, nothing is written and the step is tried again.
5. **A rotation only moves forward.** A database trigger refuses a step that goes backwards and
   every status change that is not in the transition table.

The staged replacement is an envelope sealed for the version id it will become, so `STORE`
moves ciphertext without decrypting it. A database constraint refuses a failed or cancelled
rotation that still holds one.

## 4. States

| Status              | Meaning                                                                   |
| ------------------- | ------------------------------------------------------------------------- |
| `AWAITING_APPROVAL` | Waits for a reviewer. No worker will take it                              |
| `QUEUED`            | Ready for a worker                                                        |
| `RUNNING`           | A worker holds its lease                                                  |
| `WAITING`           | Waits for synchronisation jobs or for the grace period                    |
| `RETRY_SCHEDULED`   | A step failed in a way worth repeating. Backoff from 30 seconds to 1 hour |
| `SUCCEEDED`         | Every step finished                                                       |
| `PARTIAL`           | The new value is stored. Something after it did not finish                |
| `FAILED`            | Nothing was stored                                                        |
| `CANCELLED`         | Stopped before the replacement was stored                                 |
| `NEEDS_ATTENTION`   | The provider may or may not have acted. A person has to look              |

One credential has at most one rotation in the first five states or in `NEEDS_ATTENTION`. A
partial unique index enforces it, so two requests that race produce one rotation and one
`409 ROTATION_IN_PROGRESS`.

A rotation makes at most 5 attempts. Cancelling is possible until the replacement is stored.
After that other systems may already read the new value, so the rotation can only be finished.

## 5. Durable execution

Rotations use the job pattern of the integration worker (Phase 5C), with their own tables:

1. A worker claims one rotation with `FOR UPDATE SKIP LOCKED` and takes a 60 second lease that
   it renews while it works. Any number of API instances can run workers.
2. Every write of progress is conditional on still holding the lease. A worker that lost its
   lease cannot record an outcome.
3. Before a call to a provider the step is marked in flight on the attempt. After the call the
   result is recorded and the mark is cleared.
4. A rotation whose lease ran out is recovered by the next pass. What happens depends on the
   mark, see [rotation recovery](rotation-recovery.md).

## 6. Uncertain answers

A request to a provider can time out after the provider acted. EnvVault does not repeat a
creation blindly. After an unanswered `CREATE`:

| Provider                                                        | What EnvVault does                      |
| --------------------------------------------------------------- | --------------------------------------- |
| Deduplicates creation per rotation                              | Retries. The same credential comes back |
| Can find and revoke what it issued, and the old one still works | Revokes the orphan, then retries        |
| Neither                                                         | Stops with `NEEDS_ATTENTION`            |

An unanswered `ACTIVATE` always stops with `NEEDS_ATTENTION`. An unanswered `REVOKE` is
retried, because revoking twice is harmless.

## 7. Providers

An adapter implements `RotationProvider` (`apps/api/src/lifecycle/providers/provider.ts`):
`create`, `validate`, `activate`, `revoke`, `status`, `identify`, a description of its
capabilities and settings, whether it deduplicates creation and whether the old and the new
credential can be valid together. A policy can only name a provider that is registered in
`RotationProviders`.

| Key            | State                      | Notes                                                                                                  |
| -------------- | -------------------------- | ------------------------------------------------------------------------------------------------------ |
| `manual`       | Available                  | Used by every manual policy. Issues, checks and revokes nothing                                        |
| `mock`         | Development and tests only | Keeps credentials in memory, can be told to fail at any step. Disabled when `NODE_ENV` is `production` |
| `vercel_token` | Not implemented            | A scaffold. It makes no request and cannot be selected                                                 |

There is no adapter for a real issuer in this phase. The `vercel_token` entry exists so the
provider list shows what a real adapter looks like. Before one is written, the issuer's token
endpoints, their scopes and whether two tokens can be valid together have to be confirmed
against the issuer's published API reference, and a person has to authorize EnvVault to manage
credentials on a real account. Neither happened, so no behaviour was invented.

### No address of someone's choosing

Provider settings are a flat map of at most 16 short values. Each adapter accepts only the
keys it declares and refuses the rest, so a policy has no field in which a URL or a host could
be placed, and `url`, `endpoint` and `host` are refused like any other unknown key. An adapter
for a real issuer must call that issuer's fixed base URL from server configuration, the way the
Vercel integration does, and must not log request or response bodies.

### Provider without overlap

Some issuers end the old credential the moment they create a new one. A rotation with such a
provider causes an outage until every consumer has the new value. EnvVault refuses to start one
unless the request confirms it (`acceptDowntime`, otherwise `422 ROTATION_PLAN_REQUIRED`), and
the schedule never starts one, because nobody is there to accept the outage.

## 8. Who may rotate

| Action                         | Requires on the environment                                          |
| ------------------------------ | -------------------------------------------------------------------- |
| Request a managed rotation     | `secret:rotate`                                                      |
| Request a manual rotation      | `secret:rotate` and `secret:write`, since the person picks the value |
| Rotate with deployment targets | Also `secret:read` and `secret:export`                               |
| Cancel, retry                  | The same as requesting                                               |
| Any of these when protected    | A recent password confirmation                                       |

`secret:rotate` is a data plane permission. On a protected environment it is never inherited
from a project or workspace role and needs a direct grant. It does not let anyone read a value:
no rotation route returns one, and a person with `secret:rotate` alone cannot reveal the secret
before or after.

The worker checks all of this again at the start of every attempt, with the requester's access
as it is at that moment. A rotation whose requester lost access while it waited fails with
`ROTATION_NOT_AUTHORIZED` and creates nothing.

## 9. Approval

A rotation needs approval when the policy asks for it, when the environment's lifecycle
defaults ask for it, or when the environment asks for reviewers. It then starts as
`AWAITING_APPROVAL` together with a change request of kind `SECRET_ROTATION`, written in the
same transaction.

1. Reviewers decide in the existing approval inbox, under the Phase 6 rules: no self approval,
   one decision per reviewer, decisions bound to the request's revision and digest.
2. The last required approval releases the rotation in the same transaction and the request
   becomes `APPLIED`. Nobody applies it by hand, and `apply` is refused for this kind.
3. Rejecting, cancelling or expiring the request cancels the rotation. A request expires after
   7 days.
4. The worker does not trust the rotation's status. Before it does anything it reads the
   change request itself and requires kind `SECRET_ROTATION`, status `APPLIED`, the same
   workspace and a payload that names this rotation.

## 10. Scheduling

Automatic rotation is off by default. A policy turns it on with `autoRotate`, which is allowed
only for a managed credential that has an interval or an expiry, and only by someone who holds
`secret:rotate` on the environment.

1. A rotation is queued when the interval has elapsed, or 7 days before a recorded expiry.
2. Each due date is used once. The date is part of an idempotency key with a unique index, so
   several workers waking together queue one rotation, and a rotation that failed is not
   started again for the same date.
3. A scheduled rotation runs in the name of the person who last edited the policy, with that
   person's current access. If they can no longer rotate, nothing is queued, an alert is raised
   and `rotation.schedule_refused` is audited.
4. **A schedule is not a reviewer.** On a protected environment a scheduled rotation always
   waits for approval, whatever the policy says.
5. A paused policy is skipped.

## 11. Synchronisation

After `STORE`, each target listed on the policy gets an ordinary synchronisation job through
`IntegrationSyncService`, in the requester's name. The export permissions, approval gates and
destination checks of Phase 5B and 5C apply unchanged. Rotation adds no second way to reach a
deployment provider.

1. Targets are never implied. Only mappings listed on the policy or in the request are
   synchronised, and each must belong to the rotated secret's environment.
2. A job synchronises its mapping, not one variable. It copies whatever differs between the
   environment and the target at that moment.
3. The rotation waits up to 30 minutes for the jobs. A target that failed, was refused or is
   still waiting makes the rotation `PARTIAL` with `ROTATION_SYNC_INCOMPLETE`, and the previous
   credential is not revoked.
4. `SYNCED` means the provider accepted the write. Whether running deployments picked the
   value up is reported separately as `adoption`, and is `NOT_VERIFIABLE` for every target
   today.

## 12. What is recorded

Audit events: `rotation.requested`, `rotation.approved`, `rotation.cancelled`,
`rotation.cancel_requested`, `rotation.retried`, `rotation.external_state_acknowledged`,
`rotation.recovered`, `rotation.schedule_refused`, `rotation.succeeded`, `rotation.failed`,
`rotation.partial`, `rotation.needs_attention` and `secret.rotated`. Metadata holds ids, key
names, steps, version numbers and error codes. No event, notification, alert or log line holds
a value or a provider response; an integration test searches every table for the rotated
values after each scenario.

## 13. Limits

1. No real issuer is supported yet. Managed rotation works against the mock provider only.
2. Adoption by running applications is not verified.
3. A synchronisation copies the whole mapping, so unrelated pending changes travel with it.
4. The grace period is a wait inside one rotation. It does not survive deleting the policy.
5. Rotation routes need a person's session. Machine tokens and CLI tokens are refused.
