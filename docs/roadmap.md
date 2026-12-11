# Roadmap

Where EnvVault stands and what comes next. "Completed" means implemented and
tested on a branch; nothing here is production ready (see
[security-hardening.md](security-hardening.md#10-remaining-risks-and-production-blockers)).

| Phase | Scope                                                                    | Status                       |
| ----- | ------------------------------------------------------------------------ | ---------------------------- |
| 1     | Authentication (Neon Auth), workspaces, members, invitations             | Completed                    |
| 2     | Projects, custom environments, per environment access                    | Completed                    |
| 3A    | Envelope encryption (AES-256-GCM, data keys per version)                 | Completed                    |
| 3B    | Secrets: storage, versions, reveal, audit                                | Completed                    |
| 3C    | .env import and export, history and rollback, bulk actions               | Completed                    |
| 3D    | Environment comparison, inheritance, validation, snapshots               | Completed                    |
| 3E    | Security hardening, key recovery, deployment readiness                   | Completed (on main)          |
| 4A    | Developer CLI: browser sign in, project linking, `run`, `pull`, `doctor` | Completed (on main)          |
| 4B    | Machine identities, service credentials, CI/CD authentication            | Completed (on main)          |
| 4C    | Public API conventions, TypeScript and Python SDKs, developer docs       | Completed (on main)          |
| 5A    | GitHub Actions OIDC federation and the EnvVault action                   | Completed (on main, eba51e6) |
| 5B    | Vercel, Docker and cloud runtime integrations                            | Completed (on main, 41cf480) |
| 5C    | Integration control center, automation, monitoring, notifications        | Implemented (on branch)      |
| 5     | Further deployment integrations (hosting platforms, cloud stores)        | Planned                      |
| 6     | Approvals, collaboration, temporary access, secret sharing               | Implemented (on branch)      |
| 7     | Monitoring and rotation                                                  | Planned                      |
| 8     | Enterprise features                                                      | Planned                      |
| 9     | Deployment and release                                                   | Planned                      |

## Phase 4B (implemented)

Implemented on `phase-4b/machine-identities`:

- Machine identities per project with lifecycle (disable, enable, retire),
  expiry, credential lifetime limits and activity.
- Service credentials (`evv_sk_`) stored as HMAC digests, shown once,
  rotated with overlap, revoked immediately.
- Token exchange for 15 minute machine access tokens (`evv_mt_`), narrowed
  by scope and environment, checked again on every request.
- Machine permissions limited to metadata, variable names and runtime
  values; grants checked against the granter's own access; protected
  environments only through direct grants.
- Machine routes separated from people's routes in both directions.
- CLI machine mode (`ENVVAULT_SERVICE_CREDENTIAL`, `envvault auth service`,
  `envvault run`), dashboard section, SDK, OpenAPI, audit events, CI
  examples.

Not in 4B:

- OIDC workload identity federation (planned, schema reserved).
- Deployment synchronization (Phase 5).

## Phase 4C (implemented)

Implemented on `phase-4c/api-sdk-ecosystem`:

- API conventions documented and enforced: one error envelope with a published code
  catalog, three pagination styles, idempotency keys, request ids, rate limit headers,
  deprecation headers (`Deprecation`, `Sunset`, `Link`) and a versioning policy.
- OpenAPI access metadata (callers, permissions, step up, deprecation) generated from
  the decorators the guards enforce, with a test that fails on drift.
- No new authentication: people, CLI tokens and machine tokens only; no personal API keys.
- TypeScript SDK: `EnvVaultMachineClient`, `@envvault/sdk/node`, cancellation,
  rate limit metadata and opt in retries for safe requests, pagination iterators,
  request ids on errors, package metadata, README and changelog.
- Python SDK (`packages/sdk-python`): sync and async clients, machine credential
  exchange and renewal, typed models and errors, `python -m envvault run`.
- `/developers/api` reference page (read only, no request console, no tokens).
- Examples for Node.js, Next.js, Python and CI, run against a local API in tests.
- Docs: [developer-guide.md](developer-guide.md), [api-reference.md](api-reference.md),
  [api-authentication.md](api-authentication.md), [api-versioning.md](api-versioning.md),
  [sdk-typescript.md](sdk-typescript.md), [sdk-python.md](sdk-python.md).

Not in 4C:

- Publishing either SDK (both are marked private until the licence and registries are
  decided; release steps are documented).
- Deployment platform integrations (Phase 5).

## Phase 5A (implemented)

Implemented on `phase-5a/github-actions-oidc`:

- GitHub Actions OIDC federation: tokens verified against GitHub's published
  keys from an explicit issuer allowlist, exchanged once for the Phase 4B
  machine access token (`POST /machine/oidc/token`).
- Trust bindings (`OIDC_FEDERATION` credentials plus `oidc_trust_policies`):
  repository and owner ids, workflow, reusable workflow, refs, GitHub
  environments, events, subject and EnvVault environments; strict rules for
  protected environments; pull_request_target never accepted.
- Binding management API, audit events and the project Integrations page with
  recent attempts and generated workflow examples.
- `packages/github-action`: bundled JavaScript action using the TypeScript SDK;
  masks values before the command runs and passes them only to it; explicit
  service credential fallback.
- TypeScript SDK OIDC mode and binding methods; six workflow examples; a local
  OIDC issuer for tests.
- Docs: [integrations/github-actions.md](integrations/github-actions.md),
  [integrations/github-oidc.md](integrations/github-oidc.md),
  [integrations/ci-security.md](integrations/ci-security.md).

Not in 5A:

- A GitHub App (writing GitHub secrets, repository discovery).
- Publishing the action.
- OIDC from other CI providers.

## Phase 5B (completed)

Merged to main at 41cf480. Tested against stand ins and synthetic secrets, not yet against live
Vercel or real Docker.

- Vercel: encrypted token connections, project linking, environment mappings
  (Development, Preview with optional branch, Production, custom environments),
  previewed and confirmed manual synchronisation of managed variables only,
  conflict detection without reading Vercel values, opt in removal, per variable
  partial results and safe retry, history and health.
- Docker: `envvault docker run` (variables by name only) and
  `envvault docker compose` (Compose secrets), refusing names that reconfigure
  Docker.
- Cloud runtimes: Node.js and Python workers (fail closed, refresh with jitter,
  stop on revocation) and a container example.
- Integrations page with provider cards, Vercel wizard, mappings, preview,
  confirmation, activity, disable and disconnect.
- Docs: [integrations/vercel.md](integrations/vercel.md),
  [integrations/docker.md](integrations/docker.md),
  [integrations/cloud-runtime.md](integrations/cloud-runtime.md).

Not in 5B:

- Automatic or scheduled synchronisation.
- Other providers (Netlify, AWS Secrets Manager, Kubernetes).
- Validation against live Vercel or a Docker daemon (manual steps documented).

## Phase 5C (implemented)

On `phase-5c/integration-automation`:

Verification and remaining operator acceptance tasks:
[Phase 5C report](integrations/phase-5c-verification.md).

- Durable sync engine: PostgreSQL jobs and attempts, leases, recovery after crashes, bounded
  concurrency, retries with backoff, dead lettering, enforced state transitions.
- Automation rules (manual, schedule, secret update, drift check, connection check), off by
  default, authorized as their creator on every run.
- Approval gate bound to one plan or policy, with separation of duties in the API and the
  database, expiry, and revalidation at execution.
- Provider capability metadata, connection health with backoff, and drift reports that never
  claim a value matched.
- In app notifications with deduplication and preferences.
- Integrations dashboard, job history, rule editor, approvals and notifications pages.
- Key retirement now refuses versions stored integration tokens use.
- Protected sources and Production targets require independent review for manual
  synchronisation and retries. Approved policies apply only to automation.
- Worker concurrency remains bounded when Redis signals and polling overlap.
- Real Redis signaling and Docker container and Compose secret delivery tests.
- Docs: [integrations/sync-engine.md](integrations/sync-engine.md),
  [integrations/automation.md](integrations/automation.md),
  [integrations/monitoring.md](integrations/monitoring.md),
  [integrations/notifications.md](integrations/notifications.md).

Not in 5C:

- Validation against live Vercel or separate worker hosts.
- Email delivery, calendar schedules, webhooks, other providers.
- Rewrapping integration tokens during key rotation (replacing the token works).
- Change request workflows (Phase 6).

## Phase 6 (implemented)

On `phase-6/approvals-collaboration`, branched from the Phase 5C commit:

- One change request system for secret changes, snapshot restores and access requests, with
  ten states and transitions enforced in the service and in the database.
- Approval policies: the number an environment asks for (at least one), named reviewers, no
  self approval, one decision per reviewer and revision, decisions bound to the revision and
  digest of the proposal, eligibility checked again when the request is applied.
- Execution through the existing secret and snapshot services, in one transaction, with
  conflict detection and no double apply.
- Direct writes closed on protected environments that ask for reviewers, for every role.
- Comments with replies, mentions, resolution and an activity timeline.
- Temporary access built on environment grants with a mandatory expiry, a reason, requests,
  early revocation and history.
- Shares of one secret version for a named recipient or an expiring link, with atomic
  retrieval limits and one answer for every dead link.
- Approval inbox, temporary access page, shares pages and a minimal retrieval page.
- Seventeen notification types in three new preference categories.
- TypeScript SDK methods for every new route.
- Docs: [collaboration/change-requests.md](collaboration/change-requests.md),
  [collaboration/approvals.md](collaboration/approvals.md),
  [collaboration/temporary-access.md](collaboration/temporary-access.md),
  [collaboration/secret-sharing.md](collaboration/secret-sharing.md),
  [collaboration/notifications.md](collaboration/notifications.md).

Not in 6:

- Change requests for protection settings and protected sync configuration (protection keeps
  its guard, syncs keep the Phase 5C approvals).
- Email or chat delivery of notifications, and live updates of open pages.
- Web forms that propose a rollback, an import or a bulk action on a reviewed environment. The
  API accepts rollback, restore and metadata items; the web app proposes creates, value
  changes, detail changes and deletes, and shows the refusal message for the rest.
- Detection of secret values pasted into comments.
- Python SDK methods for the new routes (they need a person's session; the Python SDK serves
  machine identities).
- The two Phase 6 migrations are not applied to any Neon branch.

## Phase 7 (implemented)

On `phase-7/secret-lifecycle-monitoring`, branched from the Phase 6 commit:

- Lifecycle policies per secret: category, owner, recorded expiry with its source, rotation
  interval, warning thresholds, grace period, approval, automatic rotation (off by default)
  and recipients, with explicit inheritance from environment defaults.
- Status calculated on read from the recorded expiry and the rotation history. An unknown
  expiry stays `UNKNOWN`.
- A rotation provider framework with a complete mock provider for development and tests, a
  manual provider, and a labelled scaffold for a real issuer that performs no request.
- A rotation engine with eight recorded steps on its own durable job tables: leases,
  heartbeats, bounded backoff, recovery of abandoned work, and `NEEDS_ATTENTION` where a
  provider's answer leaves the outcome unknown. The previous credential is revoked last.
- Rotation approvals through change requests of kind `SECRET_ROTATION`; scheduled rotations
  on protected environments always wait for one.
- Scheduling with one rotation per due date, and expiry warnings once per threshold.
- Credential verification with six honest results.
- Synchronisation of listed deployment targets through the Phase 5B and 5C jobs.
- Security alerts: seven event types from the lifecycle and eight detection rules over the
  audit log, with deduplication, assignment, acknowledgement, resolution and escalation.
- Lifecycle dashboard, credential lifecycle page, rotation details page and security
  monitoring dashboard.
- Twelve notification types in two new preference categories.
- TypeScript SDK methods for every new route.
- Docs: [security/credential-lifecycle.md](security/credential-lifecycle.md),
  [security/credential-rotation.md](security/credential-rotation.md),
  [security/security-monitoring.md](security/security-monitoring.md),
  [security/rotation-recovery.md](security/rotation-recovery.md).

Not in 7:

- An adapter for any real credential issuer. None was written because none could be verified
  against an issuer's documentation with an authorized account.
- Verification that running applications adopted a rotated value.
- Email or chat delivery of alerts.
- Detection rules defined by users, and correlation across accounts.
- CLI commands and Python SDK methods for the new routes (they need a person's session).
- A separate worker deployment; the lifecycle worker runs inside the API process.
- The two Phase 7 migrations are not applied to any Neon branch.

## Open issues carried from Phase 6

Recorded on 2026-12-08. None of these block Phase 7.

| Issue                                                   | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | What closes it                                                                                                                                                                                                |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Snapshot restore and the request outcome are not atomic | Closed on 2026-12-09 on branch `fix/snapshot-restore-atomicity`. The restore, the move to `APPLIED` and its audit event commit in one transaction. The request row is locked before anything is written, the sweeper skips rows it cannot lock, and a run that did not close the request reports what is stored. Covered by `snapshot-restore-atomicity.int-spec.ts`.                                                                                                                                                                                                                                          | Notifications are still sent after the commit in every request kind, so a crash right after a commit leaves the correct state and audit trail but no notification. Closing that needs a transactional outbox. |
| Dependency audit reports critical and high advisories   | Closed on 2026-12-08 on branch `fix/security-dependencies`. `pnpm audit` reports no advisories. Versions are listed in [security hardening](security-hardening.md#8-dependencies-and-configuration).                                                                                                                                                                                                                                                                                                                                                                                                           | A run of the CLI spawn tests on a real Windows machine.                                                                                                                                                       |
| Full database suite not rerun after its test fix        | Closed. Rerun on 2026-12-08 on its own: 201 of 201 integration tests and 36 of 36 unit tests pass.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Nothing.                                                                                                                                                                                                      |
| Four API integration tests skipped                      | Explained, not run locally. Two in `cli-docker.int-spec.ts` need `INTEGRATION_TEST_DOCKER=1` and a Docker engine with a cached `postgres:16` image. Two in `integration-signal.int-spec.ts` need `INTEGRATION_TEST_REDIS_URL`. On 2026-12-08 the development machine had neither Docker nor Redis installed, and installing them was not part of the task. CI sets the Redis variable, so those two run there. The CI job `integration-docker` sets the Docker flag on an Ubuntu runner and pulls `postgres:16` first. The pair has never run anywhere before that job, so its first run is their first proof. | Read the first `integration-docker` run after the branch is pushed, and fix what it finds.                                                                                                                    |
| Intermittent Next.js startup failures                   | Closed on 2026-12-08. The cause was the upgrade notice Next.js 16.4.1 printed before exiting. On 16.4.6 the dev server started 8 times out of 8 without it.                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Nothing. Reopen if a start fails again.                                                                                                                                                                       |
| Notifications are sent after the commit                 | Open, follow up. Every change request kind commits first and notifies afterwards, so a crash right after a commit leaves correct state and a correct audit trail but no notification. Found on 2026-12-09 while fixing the snapshot restore.                                                                                                                                                                                                                                                                                                                                                                   | A transactional outbox for notifications: write the notification intent in the same transaction and deliver it from a worker.                                                                                 |
| Key change alerts are in app only                       | Open, follow up. Found on 2026-12-09. When a workspace has one holder of `workspace_key:manage`, a key change waits 24 hours and that holder is alerted. The alerts and the reminder exist only inside the application, so they do not protect against a taken over sole owner account: the person in control is the only one told.                                                                                                                                                                                                                                                                            | An out of band channel (email or a webhook) for CRITICAL alerts on the workspace key. Not built.                                                                                                              |

## Later phases

The outlines below are placeholders until each phase is specified.

- **5, Further deployment integrations.** Delivering configuration to hosting and
  deployment platforms with machine identities.
- **8, Enterprise features.** Managed KMS, SSO and organisation controls.
  Also planned for this phase: a workspace audit log page. The API already records
  every access and change; the web application has no page that lists them. The
  placeholder at `/audit-logs` was removed on 2026-12-09 and nothing replaces it yet.
- **9, Deployment and release.** Running EnvVault in production.

Known prerequisites for production regardless of phase are listed in
[security-hardening.md, section 10](security-hardening.md#10-remaining-risks-and-production-blockers).
