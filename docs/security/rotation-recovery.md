# Rotation recovery

What to do when a rotation does not finish. For how rotation works, see
[credential rotation](credential-rotation.md).

## 1. Read the rotation first

Open the rotation details page, or `GET .../environments/{id}/rotations/{rotationId}`. Four
fields say where things stand:

| Field            | Tells you                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------- |
| `status`, `step` | Where it stopped                                                                                              |
| `newVersion`     | Whether the new value is stored (`null` means it is not)                                                      |
| `external`       | What the provider confirmed: `created`, `activated`, `previousRevoked`, `replacementRevoked`, `uncertainStep` |
| `targets`        | The result per deployment target                                                                              |
| `errorCode`      | Why                                                                                                           |

The rule that makes recovery safe: **the previous credential is revoked last.** Unless
`external.previousRevoked` is true, the credential that was in use before the rotation is still
valid at its issuer. The one exception is a provider without overlap, covered in section 6.

## 2. By status

| Status            | Stored value    | What to do                                                |
| ----------------- | --------------- | --------------------------------------------------------- |
| `FAILED`          | Unchanged       | Fix the cause, then retry. A new rotation starts          |
| `CANCELLED`       | Unchanged       | Nothing. Request a new rotation when ready                |
| `RETRY_SCHEDULED` | Depends on step | Nothing. It runs again by itself, up to 5 attempts        |
| `WAITING`         | New             | Nothing. It waits for synchronisation or the grace period |
| `PARTIAL`         | New             | Fix what is left, then retry. The same rotation continues |
| `NEEDS_ATTENTION` | Depends on step | Check the provider by hand, then acknowledge and retry    |

## 3. Failed

Nothing was stored and the previous credential was not touched.

| `errorCode`                  | Cause                                                         | Fix                                                |
| ---------------------------- | ------------------------------------------------------------- | -------------------------------------------------- |
| `ROTATION_PROVIDER_FAILED`   | The provider refused, or stayed down for 5 attempts           | Check the provider, then retry                     |
| `ROTATION_VALIDATION_FAILED` | The provider rejected the replacement (`validation` says how) | Fix scopes or settings at the provider, then retry |
| `ROTATION_NOT_AUTHORIZED`    | The requester lost access before the worker ran               | Someone with `secret:rotate` requests it again     |
| `ROTATION_APPROVAL_MISSING`  | The approval was rejected, cancelled or expired               | Request it again                                   |
| `ROTATION_PROVIDER_INVALID`  | The provider or its settings are no longer usable             | Correct the policy                                 |
| `LIFECYCLE_POLICY_REQUIRED`  | The policy was deleted meanwhile                              | Create the policy again                            |
| `ROTATION_WORKER_LOST`       | Workers stopped 5 times in a row                              | Check the API's health, then retry                 |

A replacement that failed validation was revoked where the provider allows it;
`external.replacementRevoked` says whether it was. If it is false and `external.created` is
true, an unused credential exists at the issuer. Revoke it there.

Retry with `POST .../rotations/{id}/retry`. The new rotation links back through `retryOfId`.

## 4. Partial

The new value is the secret's current version. Something after it did not finish.

| `errorCode`                  | State                                                                                          | Fix                                                    |
| ---------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `ROTATION_SYNC_INCOMPLETE`   | Some targets still hold the old value. The old credential is still valid, so they keep working | Fix the target (see `targets[].errorCode`), then retry |
| `ROTATION_PROVIDER_FAILED`   | The provider refused to activate the replacement. The old credential is still valid            | Fix at the provider, then retry                        |
| `ROTATION_REVOCATION_FAILED` | The new credential is in use. The old one was not revoked and may still be valid               | Retry, or revoke it at the issuer                      |
| `ROTATION_NOT_AUTHORIZED`    | The requester lost access after the value was stored                                           | Someone with access retries                            |

Retrying a partial rotation continues the same rotation from the step it stopped at. It does
not create another credential and does not store another version. Targets that already have
the value are skipped, failed ones get a new synchronisation job, and a job that was still
running is checked again.

A target in `AWAITING_APPROVAL` waits for its own Phase 5C approval. Approve the
synchronisation in the integration approvals list, then retry the rotation.

If the old value is needed back, use the secret's history: the previous version is an ordinary
version and can be restored like any other, under the usual permissions and review rules. Do
that only while `external.previousRevoked` is false.

## 5. Needs attention

EnvVault asked the provider to do something that cannot be repeated safely and does not know
whether it happened. `external.uncertainStep` names the step.

**At `CREATE`.** The provider may have issued a replacement that EnvVault never received.

1. At the issuer, look for a credential created at the time of the attempt (the attempts table
   has the times).
2. If one exists and is not in use, revoke it.
3. Confirm that the credential EnvVault holds still works, for example with Verify on the
   credential's page.
4. Retry with the acknowledgement.

**At `ACTIVATE`.** The replacement is already stored in EnvVault. The provider may or may not
have made it the primary credential.

1. At the issuer, check which credential is active.
2. If the replacement is active, the remaining step is revoking the previous one. Do it at the
   issuer once consumers have the new value.
3. If it is not, activate it at the issuer or restore the previous version in EnvVault.
4. Retry with the acknowledgement to close the rotation and start a clean one.

A rotation in `NEEDS_ATTENTION` keeps the credential's rotation slot, so no other rotation,
manual or scheduled, can start until someone acknowledges. That is on purpose: a second
rotation on top of an unknown state would make it worse. The retry call requires
`acknowledgeExternalState: true` (otherwise `422 ROTATION_ACKNOWLEDGEMENT_REQUIRED`), closes the
uncertain rotation as failed, records `rotation.external_state_acknowledged` with the person's
id, and starts a new rotation.

## 6. Provider without overlap

Where the issuer ends the old credential the moment it creates a new one, a failure between
creating and storing means **no stored value is valid**. EnvVault reports this as
`NEEDS_ATTENTION` with a message that says so, and keeps the replacement at the issuer instead
of revoking it, because it is the only credential left.

1. At the issuer, create a credential by hand or find the one just issued.
2. Store it in EnvVault as a manual change of the secret (or switch the policy to manual and
   rotate with the value).
3. Acknowledge and close the stuck rotation.

This is why such a rotation needs `acceptDowntime` when requested and is never started by the
schedule.

## 7. A worker died

No action is needed. The next worker pass finds the rotation whose lease ran out, marks the
attempt `ABANDONED`, audits `rotation.recovered` and decides by the step that was in flight:

| In flight when it died | Outcome                                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- |
| Nothing                | Scheduled to retry                                                                                         |
| `CREATE`               | Retried if the provider deduplicates or the orphan could be found and revoked, otherwise `NEEDS_ATTENTION` |
| `ACTIVATE`             | `NEEDS_ATTENTION`                                                                                          |
| `REVOKE`               | Scheduled to retry, since revoking twice is harmless                                                       |

A staged replacement survives a restart: it is stored encrypted on the rotation, so the next
attempt continues with it instead of asking the provider for another.

## 8. Stopping everything

| Goal                               | How                                                   |
| ---------------------------------- | ----------------------------------------------------- |
| Stop one schedule                  | Pause the policy                                      |
| Stop one rotation before it stores | Cancel it                                             |
| Stop all workers                   | `LIFECYCLE_WORKER_POLL_SECONDS=0` and restart the API |

With workers stopped, queued rotations stay queued and running ones are recovered when a
worker starts again. Status, policies and manual changes of secrets keep working.

## 9. What recovery never does

1. It never repeats a creation whose outcome is unknown without a person's acknowledgement.
2. It never revokes the previous credential before the replacement was validated, stored,
   synchronised and activated.
3. It never skips the approval. A rotation forced into `QUEUED` in the database still fails at
   the worker with `ROTATION_APPROVAL_MISSING`.
4. It never shows a value. Recovery works from statuses, flags and identifiers.
