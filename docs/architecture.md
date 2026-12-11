# EnvVault Architecture

> Status: **Phase 5B: Vercel, Docker and cloud runtime integrations** (on top of GitHub
> Actions OIDC in 5A, the public API and SDKs in 4C, machine identities in 4B, the CLI in 4A, and the secrets,
> encryption, projects and authorization layers of Phases 1 to 3). This document describes the architecture as
> implemented today and the boundaries that later phases build on. Sections marked
> _Planned_ describe intended designs that are not implemented yet.

## 1. Goals and constraints

EnvVault is a multi-tenant platform for managing environment variables and secrets
across workspaces, projects and custom environments. The architecture is shaped by
three non-negotiable constraints:

1. **Secrets are never stored or logged in plaintext.** Values are envelope-encrypted
   before persistence; encryption root keys never leave a managed KMS.
2. **The API is the only trust authority.** The browser, the CLI and CI runners are
   untrusted clients; every authorization decision happens server-side.
3. **Proven building blocks only.** No home-grown authentication protocols or
   cryptographic primitives.

Phase 0.1 deliberately ships a **modular monolith** (one API process, one web app).
Module boundaries inside the API are drawn so that extraction into separate services
stays possible, but there is no microservice split at this stage.

## 2. Repository layout

| Path                        | Package                                 | Responsibility                                                                              |
| --------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------- |
| `apps/web`                  | `@envvault/web`                         | Next.js App Router frontend (Server Components by default, Tailwind CSS, shadcn/ui)         |
| `apps/api`                  | `@envvault/api`                         | NestJS REST API, the system's trust boundary                                                |
| `apps/cli`                  | `@envvault/cli`                         | `envvault` command line client: sign in, project linking, `run`, `pull`, `doctor`           |
| `packages/shared`           | `@envvault/shared`                      | Framework-agnostic contracts: Zod schemas, API constants, request-ID rules                  |
| `packages/sdk`              | `@envvault/sdk`                         | Typed REST client for people, the CLI and machine identities (web server, CLI, examples)    |
| `packages/sdk-python`       | `envvault` (PyPI name, unpublished)     | Python SDK for machine identities: runtime configuration and a process runner               |
| `packages/github-action`    | `@envvault/github-action` (unpublished) | GitHub Action: OIDC exchange, masking, command runner; ships a committed bundle             |
| `examples`                  | `@envvault/example-*`                   | Node.js, Next.js, Python, CI and GitHub Actions examples with placeholder credentials       |
| `packages/database`         | `@envvault/database`                    | Prisma schema, migrations and client factory (**server-only**)                              |
| `packages/crypto`           | `@envvault/crypto`                      | Envelope-encryption boundary: KMS provider interface + AES-256-GCM cipher (**server-only**) |
| `packages/config`           | `@envvault/config`                      | Shared TypeScript, ESLint and Prettier configuration                                        |
| `infrastructure/docker`     | none                                    | Docker Compose for local PostgreSQL and Redis                                               |
| `infrastructure/deployment` | none                                    | Deployment manifests (_planned_)                                                            |
| `docs`                      | none                                    | Architecture and project documentation                                                      |

### Package dependency rules

```mermaid
graph TD
  web["apps/web"]
  api["apps/api"]
  cli["apps/cli"]
  sdk["packages/sdk"]
  shared["packages/shared"]
  db["packages/database"]
  crypto["packages/crypto"]

  api --> shared
  api --> db
  api -. "Phase 1" .-> crypto
  cli --> sdk
  sdk --> shared
```

- `shared` has no dependencies other than Zod and must stay runtime-agnostic (browser, Node, edge).
- `database` and `crypto` are **server-only**. They must never be imported by `apps/web`
  or `packages/sdk`, because that would pull server code (and potentially key-handling
  logic) towards untrusted runtimes.
- Apps never import from each other. Shared behaviour moves into a package.
- `config` is a dev-time dependency only.

All packages are native ESM (`"type": "module"`), compiled with `tsc` to `dist/`, and
consumed through `workspace:*` dependencies and their `exports` maps. Turborepo builds
dependencies first (`dependsOn: ["^build"]`).

## 3. Trust boundaries

```mermaid
flowchart LR
  subgraph Untrusted
    browser["Browser"]
    cli["CLI / CI runners"]
  end
  subgraph Edge["Web tier"]
    web["Next.js (apps/web)<br/>BFF: Neon session cookies, no DB access"]
  end
  subgraph Trusted["API tier (trust boundary)"]
    api["NestJS API (apps/api)"]
  end
  neon["Neon Auth<br/>users, passwords, sessions, JWKS"]
  subgraph Data["Data & key management"]
    pg[("PostgreSQL<br/>ciphertext + wrapped data keys")]
    redis[("Redis<br/>planned: rate limits, queues")]
    kms["Managed KMS<br/>root keys (never exported)"]
  end

  browser -->|HTTPS| web
  browser -->|HTTPS + CORS allow-list| api
  cli -->|HTTPS| api
  web -->|"server-side, Bearer JWT"| api
  web -->|"sign-in, sessions, token"| neon
  api -->|"JWKS, password re-verify"| neon
  api --> pg
  api -.-> redis
  api -. "Phase 1" .-> kms
```

- The **web app has no database access**. Its only server secret is
  `NEON_AUTH_COOKIE_SECRET` (validated lazily by `src/server-env.ts`). Public
  configuration (`NEXT_PUBLIC_*`) is validated at build/start time by `src/env.ts`.
- **Neon Auth** owns credentials. The API trusts only tokens it verifies against Neon's
  JWKS; it never trusts user or workspace IDs supplied by the client.
- The **API** is the only component that talks to PostgreSQL, Redis and (later) the KMS.
- **PostgreSQL** will only hold ciphertext and KMS-wrapped data keys, never plaintext
  secret values and never root keys.

## 4. API (apps/api)

### 4.1 Module structure

```
src/
  main.ts                 bootstrap: load + validate env, create app, listen
  app.module.ts           AppModule.register(env) — composes feature modules
  app.setup.ts            HTTP config shared by main.ts and e2e tests
  config/                 Zod env schema, .env loading, APP_ENV provider
  common/
    filters/              AllExceptionsFilter (uniform error envelope)
    pipes/                ZodValidationPipe (input validation)
    logging/              pino-http configuration, request-ID resolution
  database/               DatabaseService (Prisma client lifecycle)
  health/                 GET /api/v1/health, GET /api/v1/health/ready
  encryption/             EncryptionModule: key provider, SecretEncryptionService (no routes)
  secrets/                SecretsModule: SecretTransfersController (import, export, bulk),
                          SecretsController (CRUD, reveal, history, rollback), SecretVault
                          (the only path to the cipher), SecretAuthorizationService,
                          SecretRateLimiter and one service per concern
  intelligence/           IntelligenceModule: environment comparison, effective configuration
                          and inheritance, validation rules, readiness, snapshots, drift and
                          restore; reuses SecretVault, SecretAuthorizationService and
                          SecretRateLimiter, so every plaintext read follows the same rules
  rate-limit/             RateLimitModule: Redis or memory storage, per user guard,
                          SensitiveRateLimiter and the route level SensitiveActionGuard
  integrity/              Integrity keys (audit seals, idempotency) and the audit sealer
  audit/                  Seal encoding, sealing passes and chain verification
  idempotency/            IdempotencyInterceptor (`@Idempotent()` on mutations)
  retention/              Retention policies, purge runs and the maintenance worker
  ops/                    Operator CLI (`pnpm ops`): keys, keyring backups, audit
  collaboration/          CollaborationModule: change requests, the executor, comments,
                          the approval inbox, temporary access, secret shares and their
                          sweep; writes go through SecretVault and SnapshotService
  lifecycle/              LifecycleModule: lifecycle policies and status, rotation
                          requests, the rotation engine and its worker, provider adapters,
                          expiry warnings, detection rules and security alerts
```

New domains (workspaces, projects, environments, secrets) are added as feature modules
next to `health/`, each owning its controller, service and DTO schemas.

### 4.2 Request pipeline

Every request passes through the same stack, in order:

1. **Helmet** sets security headers (CSP, HSTS, `nosniff`, frame protection) and
   removes `X-Powered-By`.
2. **CORS** uses an exact-match origin allow-list from `CORS_ORIGINS`. Wildcards are
   rejected by env validation; production requires `https` origins.
3. **JSON body parser** has a 100 kB limit. Malformed or oversized bodies return
   400 or 413 envelopes.
4. **pino-http** resolves the request ID and logs request completion.
5. **ThrottlerGuard** applies global rate limiting (`RATE_LIMIT_MAX` per
   `RATE_LIMIT_TTL_SECONDS`, per client IP).
6. **Versioned routing**: the global prefix `api` plus URI versioning gives `/api/v1/...`.
   Unversioned paths return 404.
7. **Pipes**: `ZodValidationPipe(schema)` validates body, query and params, using
   schemas from `@envvault/shared` where they are part of the public contract.
8. **AllExceptionsFilter** turns every error into the uniform envelope.

### 4.3 Error contract

All non-2xx responses share one shape (`apiErrorResponseSchema` in `@envvault/shared`):

```json
{
  "error": {
    "statusCode": 404,
    "code": "NOT_FOUND",
    "message": "Cannot GET /api/v1/unknown",
    "requestId": "3f2b8c1e-7a4d-4e9b-9c1a-2d5e6f7a8b9c",
    "issues": [{ "path": "name", "message": "Too small" }]
  }
}
```

- 5xx responses always use a generic message. Stack traces and internal error
  messages are logged server-side, never returned.
- Validation `issues` contain field paths and messages, never submitted values.

### 4.4 Request IDs and logging

- A client-supplied `x-request-id` is accepted only if it matches
  `^[A-Za-z0-9._-]{8,128}$`; otherwise the API generates a UUID. The resolved ID is
  echoed in the response header and included in error bodies and logs.
- Logs are structured JSON (pino) in production and pretty-printed in development.
- **Logging policy:** the request/response serializers are _allow-lists_: method, path
  **without query string**, status code, request ID and timing. Headers (including
  `Authorization` and cookies), query strings and request bodies are never logged. A
  redaction list adds defence in depth. A unit test pushes a request carrying secrets
  in every one of those places through the logger and asserts none of them appear.
- Prisma's own console logging is disabled; database errors surface as exceptions.

### 4.5 Configuration

`src/config/env.ts` defines a Zod schema for all API configuration. `main.ts` validates
it once at startup and passes the immutable result into `AppModule.register(env)`, which
exposes it through the `APP_ENV` injection token. Invalid configuration aborts startup
with messages that name the variables but **never echo their values**.

For local development, `.env` files are merged without overriding real environment
variables (precedence: process env > `apps/api/.env` > root `.env`). Deployed
environments should inject configuration through the platform's secret mechanism.

### 4.6 Health checks

| Endpoint                   | Purpose   | Behaviour                                                                                                                    |
| -------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/health`       | Liveness  | Always 200 while the process serves requests; no dependency checks                                                           |
| `GET /api/v1/health/ready` | Readiness | Database reachable and migrated (2 s timeout), configured keys usable; also reports the rate limit store; 503 when not ready |

The Prisma client connects lazily, so the API can start (and report liveness) before
the database is reachable. Readiness never exposes connection error details.

### 4.7 Rate limiting

Three layers ([security-hardening.md, section 5](security-hardening.md#5-controls-added-or-verified)):
a coarse per address limit before authentication (`@nestjs/throttler`), a per user limit
after it, and per user limits on sensitive actions after authorization. Counters are per
instance (`RATE_LIMIT_STORE=memory`) or shared in Redis (`RATE_LIMIT_STORE=redis`, required
for more than one instance). If Redis fails, general limits fall back to per instance
counting and sensitive actions are refused. Set `TRUST_PROXY=true` only behind a trusted
proxy, so that client addresses are derived correctly.

### 4.8 Background work and operator tooling

The API process also runs the audit sealer (every `AUDIT_SEAL_INTERVAL_SECONDS`) and the
maintenance worker (retention jobs, expired idempotency records). Both stop on shutdown and
can be turned off with 0. Operator commands (`apps/api/src/ops`, run with `pnpm ops`) cover
key rotation, rewrap, retirement, keyring backup and restore, and audit sealing and
verification; they read the same configuration as the API.

### 4.9 Public API surface (Phase 4C)

There is one API (`/api/v1`) for the web app, the CLI, machine identities and SDKs; no
separate public gateway or key mechanism exists. Its published contract is generated, not
written by hand:

- **Schemas** come from the Zod validators in `@envvault/shared` that the routes run.
- **Access metadata** comes from `RouteAccessService` (`apps/api/src/openapi/route-access.ts`),
  which reads the same decorators the guards enforce (`@Public`, `@AllowCliToken`,
  `@MachineRoute`, permissions, step up, `@Deprecated`) through Nest's discovery service.
  Each operation publishes `x-envvault-callers`, `x-envvault-permission`,
  `x-envvault-gate-permission` and `x-envvault-step-up`.
- **Error codes** come from `API_ERROR_CATALOG` and are published as
  `x-envvault-error-codes`.
- `apps/api/test/openapi.int-spec.ts` fails when a route is missing from the document, when
  the documented callers or permissions differ from the decorators, when operation ids
  repeat, when a schema reference or security scheme does not resolve, when an operation
  lacks its `429` response, or when the published error codes differ from the catalog.

`DeprecationInterceptor` adds `Deprecation`, `Sunset` and `Link` headers to routes marked
`@Deprecated` ([api-versioning.md](api-versioning.md)). Conventions for errors, pagination,
idempotency and request ids are in [api-reference.md](api-reference.md); callers and token
routing in [api-authentication.md](api-authentication.md).

The SDKs are clients of this contract only. All decryption, authorization, rate limiting and
audit stay in the API; the Python SDK implements no cryptography, and both SDKs retry only
requests that are safe to repeat.

### 4.10 GitHub Actions OIDC (Phase 5A)

GitHub jobs authenticate without a stored credential:

- **Trust bindings** are `OIDC_FEDERATION` rows in `service_credentials` (issuer, audience,
  scopes, expiry, revocation) with an `oidc_trust_policies` row of claim conditions (repository
  and owner ids, workflow, reusable workflow, refs, GitHub environments, events, subject,
  EnvVault environments). Access tokens keep referencing `service_credentials`, so the Phase 4B
  token checks, revocation and per request authorization apply unchanged.
- **Verification** (`OidcVerifier`): exact issuer allowlist, discovery and JWKS from that issuer
  only, asymmetric algorithms, time and lifetime checks, then claim parsing. Keys are cached per
  process; failures fail closed.
- **Exchange** (`OidcExchangeService`, `POST /machine/oidc/token`): replay check in the shared
  limit store, per repository limit, binding evaluation with the shared `githubMismatch` and
  `protectedPolicyProblems` rules, then a normal machine access token. Per request, a disabled
  binding stops its tokens.
- **Management** (`OidcBindingsService`): project scoped routes with `service_identity`
  permissions, step up and the creator's own authority on bound environments.
- **Action** (`packages/github-action`): bundled with esbuild for Node 24; uses the TypeScript SDK's
  machine client in OIDC mode, masks values with `@actions/core`, and runs the command as a child
  process with a filtered environment.

Details: [integrations/github-oidc.md](integrations/github-oidc.md),
[integrations/github-actions.md](integrations/github-actions.md).

### 4.11 Deployment integrations (Phase 5B)

- **Connections** reuse `integration_connections`: the provider token is envelope
  encrypted with the workspace keyring through `SecretCipher.encryptCredential`
  (domain `envvault/integration-credential`, data key purpose
  `integration-credential`, bound to workspace and connection id).
- **Mappings** (`integration_environment_mappings`) tie an EnvVault environment to a
  Vercel target, branch or custom environment; **managed variables**
  (`integration_managed_variables`) record the Vercel variables EnvVault wrote, with
  the provider `updatedAt` and the EnvVault version pushed.
- **Planning** (`sync-plan.ts`) compares EnvVault versions, Vercel listings (no
  values) and managed records; the plan hash binds the confirmation.
- **Running** (`IntegrationSyncService`) authorizes like an export, decrypts through
  the vault, records `integration.values_exported`, writes one variable per request
  and stores per key outcomes in `integration_sync_jobs.summary`.
- **Client** (`VercelClient`): bounded requests (10 s, 5 MiB, no redirects), fixed
  error codes, no decryption requests; base URL `VERCEL_API_URL`.
- **Docker**: `envvault docker run|compose` in the CLI; cloud runtimes use the SDKs
  (`examples/node-worker`, `examples/python-worker`, `examples/container`).

Details: [integrations/vercel.md](integrations/vercel.md),
[integrations/docker.md](integrations/docker.md),
[integrations/cloud-runtime.md](integrations/cloud-runtime.md).

### 4.12 Approvals and collaboration (Phase 6)

One module, `collaboration/`, holds everything reviewed or time limited. It owns no
cryptography and no authorization rules of its own:

| Concern              | Reuses                                                                      |
| -------------------- | --------------------------------------------------------------------------- |
| Encrypting proposals | `SecretVault.seal`, the same envelope and key as a secret version           |
| Applying a change    | The existing secret services and `SnapshotService.restore`                  |
| Who may do what      | The global guard, `evaluateProjectAccess`, `evaluateEnvironmentPermissions` |
| Temporary access     | `access_policies` with `expiresAt`; the evaluation code is unchanged        |
| Notifications        | `NotificationsService` from Phase 5C                                        |
| Rate limits          | `SensitiveRateLimiter` with four new actions                                |
| Step up, idempotency | The existing guard and interceptor                                          |

The executor is the only component that turns approvals into writes. It moves a request from
`APPROVED` to `EXECUTING` under a row lock after rechecking everything, then applies all items
and records `APPLIED` in one transaction. The write gate in `SecretAuthorizationService`
refuses direct writes on reviewed environments and lets the executor through by the request id
it carries, never by role.

A single in process sweep (`CollaborationWorkerService`) expires requests, fails requests stuck
in `EXECUTING`, closes ended grants and shares and sends the related notifications. It is
housekeeping: expiry of requests, grants and shares is enforced where they are used. No queue,
socket or other realtime infrastructure was added; open pages refresh on navigation and after
actions.

Details: [collaboration/change-requests.md](collaboration/change-requests.md),
[collaboration/approvals.md](collaboration/approvals.md),
[collaboration/temporary-access.md](collaboration/temporary-access.md),
[collaboration/secret-sharing.md](collaboration/secret-sharing.md).

### 4.13 Secret lifecycle, rotation and monitoring (Phase 7)

One module, `lifecycle/`. Like `collaboration/` it owns no cryptography and no authorization
rules of its own:

| Concern                 | Reuses                                                                     |
| ----------------------- | -------------------------------------------------------------------------- |
| Encrypting replacements | `SecretVault.seal`, sealed for the version id the replacement becomes      |
| Storing a rotated value | `SecretRepository.update`, the same path as any change of a secret         |
| Approval                | Change requests of kind `SECRET_ROTATION` and the Phase 6 decision rules   |
| Synchronisation         | `IntegrationSyncService`, as ordinary Phase 5B and 5C jobs                 |
| Background access       | `backgroundCaller` and `backgroundEnvironment` from the integration worker |
| Notifications           | `NotificationsService`, with two new preference categories                 |
| Rate limits, step up    | `SensitiveRateLimiter` with one new action; the existing step up check     |

Three parts:

1. **Status** is calculated, not stored. Health comes from the recorded expiry on every read;
   workflow comes from the credential's rotations. The same rule exists in
   `@envvault/shared` and as SQL in `LifecycleRepository`, and a test compares them.
2. **The rotation engine** runs a rotation as eight recorded steps (authorize, create,
   validate, store, synchronise, activate, revoke, complete). Its durability mirrors the
   integration worker without sharing its tables: a claim with `FOR UPDATE SKIP LOCKED`, a
   renewed lease, writes conditional on the lease, an in flight mark around each provider
   call, bounded backoff and recovery of abandoned work. The previous credential is revoked
   only in the last step. A provider answer that leaves the outcome unknown stops the rotation
   for a person (`NEEDS_ATTENTION`) unless repeating is provably safe.
3. **The monitor** runs on the same worker pass: it queues due schedules (one per due date,
   by a unique idempotency key), sends expiry warnings once per threshold, evaluates detection
   rules over the audit log and escalates unattended alerts.

Provider adapters implement one interface and are registered in code. A policy can only name
a registered key and settings the adapter declares, so no request goes to an address a user
typed. A mock adapter (disabled in production) and an unavailable scaffold ship; no adapter
for a real issuer exists yet.

Details: [security/credential-lifecycle.md](security/credential-lifecycle.md),
[security/credential-rotation.md](security/credential-rotation.md),
[security/security-monitoring.md](security/security-monitoring.md),
[security/rotation-recovery.md](security/rotation-recovery.md).

## 5. Web (apps/web)

See **[design-system.md](design-system.md)** for tokens, components and module guidelines.

- **Next.js App Router**; pages are React Server Components by default. Client
  components are limited to interactive pieces (navigation, menus, dialogs, tables).
- **Route groups:** `(marketing)` for the landing page and the API reference
  (`/developers/api`, rendered server side from the OpenAPI document, read only, no tokens)
  and `(app)` for the dashboard
  shell (`/dashboard`, `/workspaces`, `/projects`, `/members`, `/audit-logs`,
  `/integrations`, `/notifications`, `/settings`, `/design-system`), with route-level
  `loading.tsx` and `error.tsx`.
- **Live vs preview:** `/dashboard` shows live API health and readiness, fetched
  server-side through `@envvault/sdk`. All other modules are labelled _Preview_ and
  show no fabricated data.
- **Styling:** Tailwind CSS v4 with shadcn/ui conventions over Radix primitives.
  Semantic OKLCH tokens are in `src/app/globals.css`; the theme can be light, dark or
  system (next-themes).
- **Boundary:** the web app imports `@envvault/shared` and `@envvault/sdk` only, never
  `@envvault/database` or `@envvault/crypto`.
- **Accessibility:** skip link, landmark regions (`header`/`nav`/`main`/`footer`),
  labelled sections, visible focus rings, `prefers-reduced-motion` support, and a
  responsive layout (verified free of horizontal overflow at 375 px by Playwright).
- **Security headers** (`src/security-headers.ts`, applied in `next.config.ts`):
  CSP with `frame-ancestors 'none'` and `connect-src` restricted to the configured API
  origin, `nosniff`, `X-Frame-Options: DENY`, Referrer-Policy, Permissions-Policy, and
  HSTS in production. The CSP currently allows `'unsafe-inline'` scripts because Next.js
  injects inline bootstrap scripts. A nonce-based CSP will be introduced together with
  authenticated pages.
- No fake authentication: the user menu states "Not signed in" and sign-in actions are
  disabled until Phase 1.

## 6. Data layer

See **[database.md](database.md)** for the ERD, tenancy boundaries, authorization
flow, constraint catalogue and deletion policy.

- **PostgreSQL 18**, accessed through **Prisma 7** with the `prisma-client` generator
  (ESM output in `packages/database/src/generated`, which is git-ignored and regenerated
  by `db:generate`) and the `@prisma/adapter-pg` driver adapter.
- Multi-file schema in `packages/database/prisma/schema/` covering identity, projects,
  secrets, access, governance and integrations (25 tables). Two migrations: a
  Prisma-generated `init` and handwritten `integrity_constraints` (CHECKs, partial
  indexes, triggers, deferred FKs).
- **Tenant isolation in the database:** composite foreign keys
  `(workspace_id, parent_id)` make cross-workspace references impossible, and triggers
  make tenancy columns immutable. **Authorization stays in the API**: a tenant id is
  never treated as proof of access.
- Secret values exist only as envelope-encrypted `secret_versions`. Nothing is stored
  in plaintext and no root keys are stored.
- `packages/database` exports the client factory, `withTransaction`, tenant-scoped
  repositories (`WorkspaceScope`), `checkDatabaseHealth`, constraint-error
  classification and the permission/role catalog.

## 7. Encryption architecture

Implemented in Phase 3A (`packages/crypto`, `apps/api/src/encryption`): envelope
encryption with AES-256-GCM from `node:crypto`. Each secret version gets a fresh data
key, and a key encryption key held by a `KeyManagementProvider` wraps it. Since Phase 3B
the secrets API ([secrets.md](secrets.md)) encrypts every value before its transaction
starts and decrypts only in the audited reveal route.

```
 plaintext ──► SecretCipher.encryptSecret(value, {workspace, project, environment, secret, version})
                 │  fresh DEK ── AES-256-GCM(value, AAD = domain ‖ format ‖ context)
                 │  provider.generateDataKey ── AES-256-GCM(DEK, AAD = domain ‖ key ref ‖ context)
                 ▼
   SecretEnvelope { formatVersion, algorithm, providerId, keyId, keyVersion,
                    wrappedKey, nonce, ciphertext, tag } ──► secret_versions
```

- Only the local, self-managed provider exists. It is for development and testing and is
  refused in production. A managed KMS provider is required before production use.
- Keys never touch the database or Git. They are created only by `pnpm crypto:init:dev`
  and rotated with `pnpm crypto:rotate:dev`. Re-wrapping changes only the wrapped key.
- `EncryptionModule` has no HTTP routes. The keyring is validated before the app is
  created, and a broken keyring stops start-up with a dedicated error.

Details: [encryption.md](encryption.md), [key-management.md](key-management.md),
[threat-model.md](threat-model.md).

## 8. Authentication and authorization

See [authentication.md](authentication.md) for the full design.

- **Neon Auth** (managed Better Auth) authenticates users. EnvVault stores no passwords
  and implements no authentication cryptography. Neon's tables (`neon_auth` schema) are
  never touched by EnvVault migrations.
- The web app is a backend-for-frontend: the browser holds only HTTP-only Neon cookies,
  and the Next.js server mints a short-lived EdDSA JWT for each API call.
- The API verifies those JWTs against the branch's JWKS (issuer, audience, algorithm,
  expiry, maximum age). It then applies EnvVault-owned state: per-user revocation
  boundaries, account status and email verification.
- Authorization is default deny. Every route declares `@Public`, `@Authenticated` or
  `@RequireWorkspacePermission`; undeclared routes return 403. Workspace access requires
  an ACTIVE membership whose role grants the permission. Non-members get 404.
- Sensitive actions (`@RequireStepUp`) require the password to be re-verified with Neon
  Auth within the last 10 minutes.
- Workspace management (roles, members, invitations, archive, ownership transfer,
  onboarding) is described in [workspaces.md](workspaces.md). Workspace roles never grant
  secret access; that is reserved for project and environment roles and access policies.
- Projects and environments add two levels below the workspace:
  `@RequireProjectPermission` and `@RequireEnvironmentPermission`. The guard resolves the
  workspace → project → environment chain in one query (404 outside the chain, 409 when
  archived) and evaluates permissions with the pure evaluator in
  `packages/shared/src/domain/access.ts`: project roles, per-environment ALLOW/DENY
  grants (DENY wins), and protected environments that never inherit data-plane
  permissions. See [authorization.md](authorization.md), [projects.md](projects.md) and
  [environments.md](environments.md).
- The API publishes an OpenAPI 3.0 document at `GET /api/v1/openapi.json`, generated from
  the request schemas; a test fails if a route is registered but not documented.
- The CLI signs in through an EnvVault brokered device authorization (Neon Auth has no
  CLI flow): the person approves in the browser with a password confirmation, and the
  API issues an opaque access token (1 hour) and a rotating refresh token (30 days, within
  a 90 day session), stored as SHA-256 hashes in `cli_sessions`. The authentication guard
  accepts CLI tokens only on routes marked `@AllowCliToken()` (reads, runtime load,
  readiness, export, own sessions); every other route returns `403 CLI_TOKEN_NOT_ALLOWED`.
  See [cli-authentication.md](cli-authentication.md).
- `POST …/environments/:id/runtime` returns decrypted values for `envvault run`. It needs
  the separate `secret:runtime` permission (not implied by `secret:export` or
  `secret:read`), applies step up on protected environments, per user and per environment
  rate limits, a value count and response size ceiling, `no-store`, and audits
  `secret.runtime_loaded` with ids only. See [cli.md](cli.md).
- `GET /api/v1/meta` publishes the API protocol version; the SDK's `checkCompatibility()`
  lets clients refuse an incompatible API before sending credentials.
- Machine identities (Phase 4B) are a principal of their own (`MachinePrincipal`, never a
  `Principal`): they authenticate with a service credential (`evv_sk_`, HMAC-SHA256 digest under
  the integrity key) at `POST /machine/token`, which issues a 15 minute access token (`evv_mt_`).
  Routes marked `@MachineRoute()` accept only those tokens and authorize in their service against
  the identity's grants (`access_policies`), confined to `environment:read`, `secret:list` and
  `secret:runtime` and to the token's scopes; every other route refuses them. See
  [machine-identities.md](machine-identities.md) and [service-credentials.md](service-credentials.md).

## 9. Testing strategy

| Layer                  | Tooling                                   | Location                      |
| ---------------------- | ----------------------------------------- | ----------------------------- |
| Package unit tests     | Vitest                                    | `packages/*/src/**/*.test.ts` |
| API unit tests         | Vitest                                    | `apps/api/src/**/*.spec.ts`   |
| API end-to-end (HTTP)  | Vitest + Supertest, full middleware stack | `apps/api/test/*.e2e-spec.ts` |
| Web component tests    | Vitest + Testing Library + jsdom          | `apps/web/src/**/*.test.tsx`  |
| Web browser end-to-end | Playwright (Chromium, production build)   | `apps/web/e2e/*.spec.ts`      |

| Database integration | Vitest against real PostgreSQL | `packages/database/test/integration/*.test.ts` |
| API integration | Vitest + Supertest, real Postgres, fake Neon JWKS | `apps/api/test/*.int-spec.ts` |
| Full-stack auth e2e | Playwright: Next dev, API, Postgres, Better Auth stand-in | `apps/web/e2e-auth/*.spec.ts` |
| TypeScript SDK contract | Vitest, SDK against the real API and Postgres | `apps/api/test/sdk.int-spec.ts` |
| Python SDK | pytest with an in process fake API; live tests driven by the API suite | `packages/sdk-python/tests`, `apps/api/test/python-sdk.int-spec.ts` |
| Examples | Node, Python and CI examples against the real API | `apps/api/test/examples.int-spec.ts` |
| OIDC federation | Vitest, real API and Postgres, local OIDC issuer with real signed tokens | `apps/api/test/oidc.int-spec.ts` |
| GitHub Action | Unit tests; the bundled action run as a runner would against the real API | `packages/github-action/src/*.test.ts`, `apps/api/test/github-action.int-spec.ts` |
| Vercel integration | Real API and Postgres against a mock Vercel API | `apps/api/test/integrations.int-spec.ts`, `apps/api/src/integrations/sync-plan.spec.ts` |
| Docker and cloud runtimes | Built CLI with a fake docker executable; example workers against the real API | `apps/api/test/cli-docker.int-spec.ts`, `apps/api/test/cloud-runtime.int-spec.ts` |

The API e2e tests build the real `AppModule` and apply the same `configureApp()` as
production, replacing only the `DatabaseService`, so they need no running database.
Integration tests (`pnpm test:integration`, run one package at a time) need
`TEST_DATABASE_URL`; the full-stack suite (`pnpm test:e2e:auth`) needs
`E2E_DATABASE_URL`. Both recreate the database's `public` schema from the migrations and
refuse to run unless the database name contains `test`. The reset pins both
`DATABASE_URL` and `DIRECT_URL` to that database, so migrations never reach a
developer's real database.

## 10. CI

`.github/workflows/ci.yml` runs on pushes to `main` and on pull requests:

1. `verify`: frozen-lockfile install, Prettier check, ESLint, typecheck, tests, build.
2. `database`: against a PostgreSQL 18 service container, validates the schema, applies
   migrations, checks for drift, seeds twice (idempotency) and runs integration tests.
3. `e2e-web`: builds the web app and runs Playwright against it (anonymous route
   protection, auth pages, headers).
4. `e2e-auth`: full-stack sign-up, sign-in, logout, password reset and authorization flows
   against a PostgreSQL service container and a local Better Auth stand-in for Neon Auth.
   No Neon credentials are used in CI.
5. `python-sdk`: on Python 3.10 and 3.13, Ruff lint and format check, mypy (strict), pytest,
   package build and `twine check`. The integration job also creates the SDK's virtual
   environment so the Python and example contract tests run.

The `verify` job also fails when `packages/github-action/dist` differs from a fresh build.

## 11. Key technology decisions

| Decision                                  | Rationale                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Modular monolith                          | Lowest operational complexity; module boundaries keep later extraction possible.                        |
| Native ESM everywhere                     | NestJS 12 is ESM-only; one module system across the repo avoids dual-package hazards.                   |
| TypeScript 6.0 (not 7.x)                  | `typescript-eslint` supports `<6.1` and Nest CLI pins `~6.0`; upgrade once the ecosystem supports TS 7. |
| Prisma 7.10 (not 8.x)                     | Prisma's npm `latest` tag pointed at an 8.0 release candidate; the stable 7.x line is used.             |
| Zod for validation                        | One schema language for env, API input and shared contracts; replaces `class-validator`.                |
| Custom env provider (no `@nestjs/config`) | Validated config is passed explicitly, so tests can supply their own without global state.              |
| Vitest for all tests                      | One fast runner for the API (NestJS 12 default), packages and the web app.                              |

## 12. Known limitations

- Authentication, workspaces, projects, environments, templates, project roles,
  environment access grants and secrets CRUD with encrypted versions are implemented.
  Phase 3C adds .env import, export, version history, rollback and bulk operations. Phase 3D
  adds environment comparison, one level configuration inheritance, validation rules with
  readiness checks, and snapshots with drift and restore. Phase 3E adds key rotation tooling,
  keyring backups, retention, shared rate limits, audit seals, idempotency and deployment
  configuration; see [security-hardening.md](security-hardening.md) for what remains. Phase
  4A adds the developer CLI with device sign in, runtime loading and `.env` export. Phase 4B adds
  machine identities, service credentials and the CLI's machine mode for CI. Phase 4C documents
  the public API, generates its access metadata from the guards, extends the TypeScript SDK,
  adds the Python SDK, examples and the `/developers/api` reference page. Neither SDK is
  published. Phase 5A adds GitHub Actions OIDC trust bindings, the EnvVault action and the
  project Integrations page; the action is not published. Phase 5B adds the Vercel
  integration (manual, previewed synchronisation), `envvault docker run|compose`
  and cloud runtime worker examples; it is not validated against live Vercel or a
  Docker daemon. Phase 5C adds the durable sync engine (jobs, attempts, leases, recovery),
  automation rules, the approval gate, connection health, drift reports, notifications and
  the integrations dashboard; see [integrations/sync-engine.md](integrations/sync-engine.md).
- Readiness is evaluated on request; snapshots are manual (no schedules or retention).
- Protected-environment change requests are modelled (`required_approvals`, change request
  tables) but not enforced. Only integration runs and automation policies have an approval
  gate (Phase 5C); broader workflows are Phase 6.
- Background work (retention, audit seals, the integration worker) runs inside API instances,
  polling PostgreSQL. There is no separate worker process.
- The OpenAPI route table is registered by hand next to the controllers (kept honest by a
  test), not derived from decorators.
- Outbound email is not configured: invitation links are shared manually (see
  [workspaces.md §4](workspaces.md#4-invitations)). Workspace logos need approved object
  storage.
- See [authentication.md §9](authentication.md#9-limitations-and-open-items) for
  authentication-specific limitations (beta SDK; password reset does not revoke tokens
  that were already issued).
- Only the local key provider exists. Production accepts an explicitly acknowledged self
  managed keyring on the API host; a managed KMS provider is still required for real
  secrets (see [security-hardening.md, section 10](security-hardening.md#10-remaining-risks-and-production-blockers)).
- Retention purges are logical deletion; copies remain in Neon history and backups.
- Rate limits are per instance unless `RATE_LIMIT_STORE=redis`; the Redis store was tested
  against an in process emulator, not a Redis server.
- The public Playwright suite serves the production build over plain http. The production
  CSP (`upgrade-insecure-requests`) makes the browser upgrade a prefetch to https, which
  fails with `ERR_SSL_PROTOCOL_ERROR` on that server (always in CI, sometimes locally). The
  landing page test ignores that one console error; it cannot occur over https.
- The full stack Playwright suite runs on `next dev` (production builds refuse plain http auth
  URLs). Two development only effects are handled there: routes compile on first request, so a
  warm up project requests the first routes before any timed assertion; and the dev tools badge
  is moved to the bottom right for that server only, because its expanded form (any dev notice,
  for example the Next.js 16.4.0 vulnerability notice) covered the mobile drawer's Settings link.
  The public suite checks that production builds have no such overlay.
- The deployment configuration in `infrastructure/deployment` has not been built or run.
- Web CSP allows inline scripts until a nonce based CSP is introduced.
- The CLI is tested on macOS and Linux; Windows is covered by unit tests only. It is not
  published to a registry. Values loaded by `envvault run` are readable by the child, by
  the same operating system user and by administrators ([cli.md](cli.md#envvault-run)).
- Machine identities have no OIDC workload identity federation yet, no request signing (access
  tokens are bearer tokens, limited to 15 minutes) and cannot write values. Service credentials
  depend on `INTEGRITY_KEY_FILE`; without it they stop working when the API restarts.
