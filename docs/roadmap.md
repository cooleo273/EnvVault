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

## Later phases

The outlines below are placeholders until each phase is specified.

- **5, Further deployment integrations.** Delivering configuration to hosting and
  deployment platforms with machine identities.
- **7, Monitoring and rotation.** Secret rotation policies and operational
  monitoring.
- **8, Enterprise features.** Managed KMS, SSO and organisation controls.
- **9, Deployment and release.** Running EnvVault in production.

Known prerequisites for production regardless of phase are listed in
[security-hardening.md, section 10](security-hardening.md#10-remaining-risks-and-production-blockers).
