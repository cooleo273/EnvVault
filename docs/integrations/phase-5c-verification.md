# Phase 5C verification

Verification date: November 9, 2026. Local development only, with synthetic values
and provider stand ins. No Neon migration, deployment, push or merge was performed.

## Repository baseline

Branch: `phase-5c/integration-automation`. Starting HEAD: `58e4a74`, following the
Phase 5B merge `41cf480` and implementation `6aee2d6`. The existing Phase 5C work was
uncommitted when this verification started. The implementation and final verification
are recorded together in a local commit on this branch. No changes were pushed.

## Delivered behavior

- Central integration dashboard with real counts and provider capability metadata.
- Durable jobs, attempts, retries, cancellation, leases, crash recovery and dead lettering.
- Opt in rules for manual runs, schedules, secret updates, reconciliation and health checks.
- Scoped integration approvals and automation policies, with independent reviewers and expiry.
- Provider health, metadata drift detection, dry run reconciliation and sync history.
- Internal notifications, preferences and deduplication.
- REST routes, OpenAPI, shared schemas and TypeScript SDK methods.

Verification closed three gaps: manual sensitive syncs now require at least one
independent reviewer, manual retries cannot inherit an automation policy, and concurrent
Redis signals and polling cannot exceed the worker concurrency limit.

## Database changes

Two additive migrations extend existing provider records:

- `20261029090000_integration_sync_statuses`
- `20261029090100_integration_automation`

They add job lifecycle and lease fields, attempts, automation rules, health history,
approvals and decisions, notifications and preferences, tenant foreign keys, indexes,
idempotency constraints and state transition triggers. Migration safety tests preserve
representative Phase 5B records and verify atomic failure and rollback followed by reapply.

Local PostgreSQL 18 has all 16 repository migrations applied. Prisma validation passes
and schema comparison reports no difference. Neon Develop and production were not
contacted. The two new migrations still need an explicitly authorized deployment;
their actual application status on Neon was not queried.

## API and SDK

The integration routes remain under
`/api/v1/workspaces/{workspaceId}/projects/{projectId}/integrations`:

| Routes                                                                      | Operations                         |
| --------------------------------------------------------------------------- | ---------------------------------- |
| `summary`                                                                   | Dashboard summary                  |
| `jobs`, `jobs/{jobId}`, `jobs/{jobId}/attempts`                             | Paginated jobs and attempt history |
| `jobs/{jobId}/cancel`, `jobs/{jobId}/retry`                                 | Cancel and retry                   |
| `{integrationId}/mappings/{mappingId}/jobs`                                 | Queue a confirmed plan             |
| `{integrationId}/mappings/{mappingId}/reconcile/preview`                    | Drift preview                      |
| `{integrationId}/health`                                                    | Health and recent checks           |
| `automation-rules`, `automation-rules/{ruleId}`                             | Rule CRUD                          |
| `automation-rules/{ruleId}/run`, `automation-rules/{ruleId}/policy-request` | Run and request policy             |
| `approvals`, `approvals/{approvalId}`                                       | Review requests                    |
| `approvals/{approvalId}/approve`, `deny`, `cancel`                          | Decisions and cancellation         |

Existing preview, sync and connection check routes remain available. Personal
notifications, read actions and preferences use `/api/v1/notifications`.

The TypeScript SDK implements the control center routes with shared response validation.
The Python SDK remains a machine identity runtime client. Integration management routes
accept people only, so no incompatible management methods were added to Python.

## Frontend and execution

Project integrations include dashboard, Vercel management, automation, approvals, job
history and job detail pages. The personal Notifications page exposes alerts and
preferences. Job filters include provider, environment, status, date range and search.

Each API instance runs a bounded worker and scheduler. PostgreSQL is authoritative,
with `FOR UPDATE SKIP LOCKED`, connection and mapping uniqueness constraints, leases,
heartbeats and expired lease recovery. Redis only wakes workers sooner; polling
continues without it. Retention removes old jobs, checks and notifications in batches.

Execution revalidates the initiator, environment, mapping, plan and approval before
decrypting each bounded batch. Protected sources and Production targets require an
independent reviewer even when `requiredApprovals` is zero. Only an approved policy
for the exact automation rule can substitute for review of an automated run. A manual
retry is a new manual request and needs its own review.

## Verification results

| Check                                                                      | Result                                                          |
| -------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Repository lint, typecheck and production builds                           | Passed; final changed API lint and typecheck also passed        |
| Shared, crypto, database unit, TypeScript SDK, CLI and GitHub Action tests | Passed                                                          |
| API unit and HTTP tests                                                    | Passed; 29 integration domain regressions also passed           |
| Web unit tests                                                             | 210 passed                                                      |
| Python SDK lint, format, types and tests                                   | Passed; 17 tests passed, one optional live suite skipped        |
| PostgreSQL integration and migration safety tests                          | 164 passed                                                      |
| Full API integration suite                                                 | 331 passed; four optional provider tests passed separately      |
| Real Redis and Docker/Compose integration tests                            | 7 passed                                                        |
| Anonymous production browser tests                                         | 28 passed                                                       |
| Authenticated browser tests                                                | All 68 covered: 67 passed together; one passed in isolation     |
| Prisma validation, migration status and schema drift                       | Passed on disposable local PostgreSQL                           |
| Secret scan including new, untracked files                                 | Passed                                                          |
| Production dependency audit                                                | No high or critical findings; one low and one moderate advisory |
| Final formatting                                                           | Passed                                                          |

The first unconstrained parallel run timed out under CPU contention. API and web unit
tests passed when rerun with two workers, without increasing their timeouts.
The authenticated browser run had one invitation assertion timeout. The same flow
passed unchanged in 17.5 seconds with fresh test servers after the other checks ended.
Its earlier rerun while other checks were active also timed out during onboarding.

## Redis and Docker

Real Redis tests cover cross instance wake ups, a constant payload without secrets and
an unavailable endpoint. The database CI job now supplies Redis and passes its test URL
through Turborepo. Docker tests run a real container with networking disabled and verify
runtime delivery without forwarding the service credential. Compose mounts a runtime
value as a secret file without setting that value in the container environment.

Enable these optional tests with `INTEGRATION_TEST_REDIS_URL` and
`INTEGRATION_TEST_DOCKER=1`. The real Docker tests expect a cached `postgres:16` image.
See [docker.md](docker.md) for commands. All test databases and Redis are disposable local
instances; the providers use synthetic tokens and values.

## Provider and security limits

- Vercel live accounts were not exercised. Tests use a mock provider; a real account
  check remains an operator acceptance task.
- Vercel values cannot be read back, so drift reports `VALUE_NOT_VERIFIABLE` rather than
  claiming equality. Uncertain writes require reconciliation and explicit overwrite.
- Separate worker hosts were not exercised; concurrent claims are tested on PostgreSQL.
- Docker, cloud runtimes and OIDC bindings have no continuous connection health API.
- Email delivery, calendar schedules, webhooks and additional providers remain outside
  this phase. Notifications stay internal.
- Integration token rewrapping during key rotation remains outside this phase. Retirement
  refuses keys that stored integration tokens still use; replacing the token is supported.

## Manual acceptance and Phase 6 handoff

- [ ] On a disposable Vercel project, connect, map, preview and sync synthetic values.
- [ ] Confirm the live provider's permission errors, timestamp behavior and uncertain writes.
- [ ] Verify the deployed worker configuration and retention intervals in staging.
- [ ] Review and explicitly authorize the two migrations before any Neon deployment.

Phase 6 is approvals and collaboration: implement change request creation, review and
application using the existing `ChangeRequest`, `ChangeRequestItem` and `ChangeApproval`
models. Reuse the established encryption and authorization services, reject self review,
bind decisions to immutable operations and revisions, and connect approved changes to
Phase 5C automation. Phase 6 implementation has not started during verification.
