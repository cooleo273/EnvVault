# Sync engine

How a synchronisation runs: the durable job, the worker that executes it, and what
happens when something fails halfway.

Related: [automation.md](automation.md), [monitoring.md](monitoring.md),
[notifications.md](notifications.md), [vercel.md](vercel.md).

## 1. Principles

- **PostgreSQL holds every job.** A Redis outage, an API restart or a worker crash
  loses no work. Redis, when configured, only wakes workers sooner.
- **A job holds what was confirmed, never what it writes.** Plan hashes, key names,
  version ids and provider ids. Values are decrypted per batch, in memory, while the
  attempt runs.
- **A provider write and a database write cannot be one transaction.** The engine is
  built to be repeated safely instead of pretending otherwise (section 6).

## 2. Lifecycle

| Status              | Meaning                                                           |
| ------------------- | ----------------------------------------------------------------- |
| `AWAITING_APPROVAL` | A reviewer must decide. Nothing has been decrypted or written.    |
| `QUEUED`            | Eligible for a worker from `scheduledAt`.                         |
| `RUNNING`           | Held by one worker under a lease.                                 |
| `RETRY_SCHEDULED`   | Failed on something temporary; `scheduledAt` is the next attempt. |
| `SUCCEEDED`         | Everything planned was done.                                      |
| `PARTIAL`           | Some variables were written and some were not.                    |
| `FAILED`            | Stopped on something a retry cannot fix.                          |
| `CANCELLED`         | Stopped by a person, a denial, an expiry or a changed plan.       |
| `DEAD_LETTERED`     | Out of attempts. Only a person can start it again.                |

The spec's suggested `PENDING` state does not exist: whether a job needs approval is
decided in the transaction that creates it, or by the worker once it has a plan a
reviewer could look at. `PARTIAL` is the 5B name for partial success and was kept so
existing clients keep working.

Moves between states are limited to the table in
`packages/shared/src/domain/sync-job.ts`. A database trigger enforces the same table,
and `packages/database/test/integration/sync-engine.test.ts` tries every pair of states
against both, so a worker bug cannot revive a finished job.

## 3. One job at a time

- **One active job per mapping**, by a partial unique index. A second request gets
  `SYNC_IN_PROGRESS`; a rule whose slot arrives while the mapping is busy skips it.
- **One running job per connection**, by another partial unique index, so one provider
  token is never used in parallel and rate limits stay predictable.
- **Bounded concurrency:** `INTEGRATION_WORKER_CONCURRENCY` jobs per API instance.
- **Idempotency key** on every job, unique per workspace: the rule and slot, the rule
  and the fingerprint of pending versions, `retry:<job>`, or the request's
  `Idempotency-Key`.

## 4. Worker

`IntegrationWorkerService` runs inside each API instance. Each pass, every
`INTEGRATION_WORKER_POLL_SECONDS`:

1. Recovers jobs whose lease expired.
2. Expires undecided approvals.
3. Evaluates due automation rules.
4. Claims and starts queued jobs up to the concurrency limit.
5. Runs due connection checks.
6. Once a day, purges old records in small batches (section 9).

Any number of instances can run it. A job is claimed with `FOR UPDATE SKIP LOCKED` in
one statement that also writes its attempt row. The lease lasts two minutes and is
renewed before every batch and at least every 20 seconds between writes.

Every write a worker makes is conditional on still holding the lease, so a worker that
lost its job (a long pause, a network partition) can no longer change it. If it notices,
it stops. If it is in the middle of one provider write it cannot be stopped, which is
what section 6 is for.

The `POST .../sync` route keeps its 5B contract: it claims the job it just created and
answers with the finished result. If the connection is busy it answers with `QUEUED`
and a worker takes over. `POST .../jobs` answers `202` straight away.

## 5. Execution

For each attempt:

1. Load the job, the integration and the mapping.
2. Refuse a disabled or disconnected integration.
3. Authorize the initiator from the database now, with the same functions as the
   request guard: `integration:manage`, `secret:read` and `secret:export`.
4. Refuse an archived or deleted target.
5. Compute the plan and hold it to what was confirmed.
6. Evaluate the approval gate now, so protection added while the job waited applies.
7. Before each batch of 25: renew the lease, check for cancellation, and check
   permissions and the integration again.
8. Decrypt that batch only, refusing a version newer than the confirmed one, and record
   the export in the audit log before anything leaves EnvVault.
9. Write each variable: mark it in flight, write, record it, clear the mark.
10. Clear values from memory after the batch.
11. Update the job, its attempt and the audit log in one transaction.
12. Send notifications and update the rule's failure count.

A permission removed during a run stops the next batch. The batch already decrypted
finishes, so at most 24 further variables are written after a revocation.

## 6. Failure and recovery

| What happened                        | What the engine does                                                                    |
| ------------------------------------ | --------------------------------------------------------------------------------------- |
| Provider rate limit                  | Stops the run, retries after `Retry-After` or the backoff, whichever is longer.         |
| Provider down or timed out           | Same, with exponential backoff from 30 seconds to one hour, plus up to 20% jitter.      |
| Token rejected or access lost        | No retry. `FAILED` or `PARTIAL`, connection marked, people told.                        |
| One variable rejected                | Carries on with the rest; `PARTIAL`. No retry.                                          |
| Five attempts used up                | `DEAD_LETTERED`. People told.                                                           |
| Access removed                       | `ACTOR_NOT_AUTHORIZED`. No retry.                                                       |
| Integration disabled or disconnected | `INTEGRATION_DISABLED`. Disconnecting also cancels active jobs.                         |
| Secret changed while queued          | `CANCELLED` with `SYNC_PLAN_CHANGED`. Nobody confirmed the new version.                 |
| Secret changed during a run          | That variable is skipped with `SYNC_PLAN_CHANGED`; the next run picks it up.            |
| Cancelled while running              | Stops at the next check. What was written stays written.                                |
| Worker crash                         | Lease expires, attempt marked `LOST`, job waits for its next attempt.                   |
| API shutdown                         | Stops between writes and schedules the next attempt.                                    |
| Redis outage                         | Nothing changes except that workers find jobs on their next poll.                       |
| Database outage                      | The pass fails and is logged; the next one carries on. Leases expire and recovery runs. |

### Uncertain outcomes

A crash between a provider write and recording it leaves EnvVault not knowing whether
the write landed. The attempt keeps the key in `inFlightKey`, and the job moves on to
its next attempt, which recomputes the plan from what the provider holds now:

- The write did not land: the plan still says create or update, and it runs normally.
- A create landed: the provider has a variable EnvVault does not manage. The plan calls
  that a conflict, and the engine leaves it alone. The item ends as `uncertain` with
  `OUTCOME_UNCERTAIN`.
- An update landed: the provider's `updatedAt` moved, which is the same conflict.

**A resumed run never overwrites something it cannot prove it wrote.** Vercel offers no
idempotency key and returns no values, so EnvVault cannot tell its own write from a
person's edit in the same moment. A person resolves it: open the reconciliation
preview, then run with overwrite confirmed.

The duplication risk this leaves: a `POST` to Vercel that times out may have succeeded.
The engine does not repeat creates within an attempt for that reason, and a later attempt
sees the variable and treats it as a conflict rather than creating it again. A duplicate
could only come from a create that landed after the plan was read, in the moment between
the two. Vercel's handling of that case has not been tested live, so check the variable
if a job reports `OUTCOME_UNCERTAIN`.

### Resumed runs and retries

A later attempt's plan differs from the confirmed one because of EnvVault's own writes.
It is accepted when every key and version matches what was confirmed. A conflict is
overwritten only if it is the same conflict that was confirmed, at the same provider
timestamp. A key or version nobody confirmed cancels the run.

`POST .../jobs/{jobId}/retry` starts a new job holding the old job's confirmed plan.
Variables already written show as unchanged and are not written again. Each job can be
retried once. A retry is a manual request, including when the original job came from a
rule. It cannot reuse that rule's automation policy, and a sensitive target needs a new
approval.

## 7. Operator runbook

| Symptom                            | Check                                                                                                                                     | Fix                                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Jobs stay `QUEUED`                 | `INTEGRATION_WORKER_POLL_SECONDS` is not 0; the API logs no `IntegrationWorker` warnings; another job is not `RUNNING` on the connection. | Start a worker. If a job holds the connection, wait for its lease to expire (two minutes). |
| Many `DEAD_LETTERED` jobs          | `errorCode` on the jobs; connection health.                                                                                               | Fix the cause, then retry each job from its page.                                          |
| `OUTCOME_UNCERTAIN`                | The attempt names the key.                                                                                                                | Open the reconciliation preview; confirm an overwrite if EnvVault's value should win.      |
| Rule paused                        | `pausedReason` on the rule.                                                                                                               | Fix the cause and turn the rule on again, which also resets its failure count.             |
| Provider rate limits               | `PROVIDER_RATE_LIMITED` on jobs.                                                                                                          | Lower `INTEGRATION_WORKER_CONCURRENCY` or lengthen rule intervals.                         |
| Duplicate sync worry after a crash | The attempts of the job.                                                                                                                  | Nothing to clean up: the unique indexes allow one active job per mapping.                  |
| Tokens unreadable after key work   | `pnpm ops keys:status` lists tokens per key version.                                                                                      | Retirement refuses versions tokens use. Replace the token in its integration.              |

## 8. Configuration

| Variable                           | Default | Meaning                                                            |
| ---------------------------------- | ------- | ------------------------------------------------------------------ |
| `INTEGRATION_WORKER_POLL_SECONDS`  | `5`     | Seconds between passes. `0` turns the worker and scheduler off.    |
| `INTEGRATION_WORKER_CONCURRENCY`   | `2`     | Jobs one instance runs at a time.                                  |
| `INTEGRATION_HEALTH_CHECK_MINUTES` | `60`    | Minutes between connection checks. `0` turns scheduled checks off. |
| `REDIS_URL`                        | unset   | Optional. Workers on other instances wake when a job is queued.    |

## 9. Retention

Finished jobs and their attempts are kept for 180 days, health checks for 30 days and
notifications for 90 days. The audit log is not affected: its retention is separate.

## 10. Limitations

- Real Redis wake ups and an unavailable Redis endpoint are covered by
  `apps/api/test/integration-signal.int-spec.ts`. Set `INTEGRATION_TEST_REDIS_URL` to a
  disposable Redis instance to enable those tests. The database CI job supplies Redis.
- Multiple API instances are covered by concurrent claims against one database, not by
  separate processes on separate machines.
- Live Vercel has not been exercised; the tests use a stand in shaped on its documented
  responses.
- Job lists are offset paginated, which is fine for history but not for very large exports.
