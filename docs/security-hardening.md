# Security hardening (Phase 3E)

This is the result of an internal security review of EnvVault after Phase 3D: what is
protected, where the boundaries are, what was found, what was fixed and what remains. It is
**not** an external penetration test, and passing the automated tests does not make the
application production ready. An independent assessment and verification on real
infrastructure are still required.

Related: [threat-model.md](threat-model.md) (encryption threats),
[key-management.md](key-management.md), [disaster-recovery.md](disaster-recovery.md),
[deployment.md](deployment.md), [operational-runbook.md](operational-runbook.md).

## 1. Protected assets

| Asset                               | Where it lives                                                                | Worst case if exposed                        |
| ----------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------- |
| Secret values                       | Encrypted in `secret_versions`; plaintext only in API memory during a request | Customer credentials leak                    |
| Key encryption keys (keyring)       | Keyring file on the API host; API memory                                      | Every value in every backup becomes readable |
| Recovery key                        | Offline, held by operators                                                    | Keyring backups become readable              |
| Integrity key                       | File on the API host                                                          | Audit seals can be forged                    |
| Session cookies, access tokens      | Browser (cookie), Next.js server, API memory                                  | Account takeover for the token lifetime      |
| Authorization state (roles, grants) | PostgreSQL                                                                    | Privilege escalation                         |
| Audit trail                         | `audit_events`, `audit_seals`                                                 | Activity can be hidden or invented           |
| Import files and exports            | Request bodies, browser downloads                                             | Bulk value leak                              |

## 2. Trust boundaries and attack surfaces

```
Browser ──(HTTPS, session cookie)──► Caddy ──► Next.js (server actions, BFF)
                                                   │ short lived JWT
                                                   ▼
                                     EnvVault API (not published) ──► PostgreSQL (Neon, TLS)
                                       │            │
                                       │            └──► Redis (rate limits, private network)
                                       └──► keyring and integrity key files (read only mount)
Operator ──(SSH)──► host ──► pnpm ops (rotation, backups, retention, audit verification)
```

Attack surfaces: the web origin (pages, server actions), the API routes (only reachable
through the web server in the reference deployment), the database (credentials held by the
API and the migration job), the key files on the host, operator tooling, CI and the
dependency tree.

## 3. Review coverage

| Area               | Checked                                                                                                                                                                                                                                                                                                                                |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OWASP Top 10       | Access control, cryptographic failures, injection (all SQL is parameterized; raw queries use tagged templates), insecure design, misconfiguration, vulnerable components, authentication, integrity, logging, request forgery                                                                                                          |
| OWASP API Top 10   | Object level authorization, authentication, property level authorization (strict schemas), resource consumption (limits and pagination), function level authorization, sensitive business flows, server side request forgery (no user supplied URLs are fetched), misconfiguration, inventory (OpenAPI route test), unsafe consumption |
| Secrets management | Plaintext in logs, errors, caches, browser storage and HTML; export and import abuse; history and rollback; key rotation, backup and loss                                                                                                                                                                                              |
| Sessions           | Token verification, expiry, revocation, step up, cross origin requests                                                                                                                                                                                                                                                                 |
| Operations         | Concurrency, retries, interrupted jobs, recovery, deployment configuration                                                                                                                                                                                                                                                             |

## 4. Findings

Severity is the reviewer's estimate of impact and likelihood for a small production
deployment. Each fixed finding has automated tests.

| #   | Severity            | Finding                                                                                                                                                                                                                   | Status                                                                                                                      |
| --- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| F1  | High                | Unhandled 5xx errors logged the raw Prisma error. Prisma messages can quote query arguments (ciphertext, wrapped keys, names, emails) and PostgreSQL details can quote row values.                                        | Fixed: minimal Prisma error format and a log serializer that keeps only codes and identifiers                               |
| F2  | High (availability) | All browser traffic reaches the API from the web server's address, so the per address limit (100 per minute) and the step up limit (5 per minute) were shared by every user. One user could lock everyone out of step up. | Fixed: per user limits after authentication; the address limit is a coarse bound                                            |
| F3  | High                | Rate limit counters were per process, so N instances allowed N times the limit. Imports, bulk changes, rollbacks, snapshot restores and permission changes had no limits.                                                 | Fixed: optional shared Redis store, fail closed policy for sensitive actions, limits for every listed action                |
| F4  | High                | Key lifecycle was incomplete: no database rewrap, no retirement with reference counts, no backups. Losing the keyring file lost every value.                                                                              | Fixed: operator tooling for rotation, resumable rewrap, verification, guarded retirement and encrypted keyring backups      |
| F5  | Medium              | Proposed values in `change_request_items` are envelopes without a key version, so retiring a key could orphan them.                                                                                                       | Fixed: retirement refuses while any exist; status reports them                                                              |
| F6  | Medium              | The audit trail relied on triggers that the database owner can disable.                                                                                                                                                   | Mitigated: HMAC seal chains with a key outside the database, verification and external head anchoring (limits in section 7) |
| F7  | Medium              | Time of check to time of use: access revoked while an import, bulk change, rollback or restore was being prepared still committed.                                                                                        | Fixed: access is evaluated again inside the write transaction                                                               |
| F8  | Medium              | A retried request (network failure, double submit) could apply a mutation twice or surface a confusing conflict.                                                                                                          | Fixed: `Idempotency-Key` with keyed fingerprints; the web server retries once with the same key                             |
| F9  | Medium              | No query timeout and a 5 second connect timeout, too short for a suspended Neon compute.                                                                                                                                  | Fixed: configurable connect (10 s) and query (30 s) timeouts                                                                |
| F10 | Medium              | Deleted variables, old versions, snapshots and audit events were kept forever with no controlled way to remove them.                                                                                                      | Fixed: retention policies with preview, confirmation, step up and safety exclusions                                         |
| F11 | Low                 | Refusals at the request guard were not audited (only refusals inside secret services).                                                                                                                                    | Fixed: one `authz.denied` event per user, route and minute                                                                  |
| F12 | Low                 | Readiness did not check that configured keys were usable.                                                                                                                                                                 | Fixed: encryption and rate limit store checks                                                                               |
| F13 | Low                 | `mysql2` and `deepmerge-ts` advisories in transitive dependencies.                                                                                                                                                        | Fixed by overrides; one reviewed exception remains (section 8)                                                              |
| F14 | Low                 | No secret scanning in CI.                                                                                                                                                                                                 | Fixed: repository scanner and gitleaks job                                                                                  |
| F15 | Deployment blocker  | The API refused every key provider in production, so it could not be deployed at all.                                                                                                                                     | Changed: an explicitly acknowledged self managed keyring is accepted in production (section 6)                              |

Snapshot capture and large imports were also slow (section 9); both were optimized.

## 5. Controls added or verified

**Logging and errors.** Request logs keep method, path without query, status and request id.
The error serializer reduces database errors to code, SQLSTATE, model, constraint and column;
crypto errors to their category; other errors to name, message and stack without attached
properties. Client errors carry fixed, safe messages. Prisma runs with `errorFormat: minimal`.

**Rate limits.** Address limit (default 1000 per minute, provisional; it is shared by every
user behind the web server and only stops floods) before authentication; per user limit
(default 600 per minute) after it; per user limits on sensitive actions after authorization,
so a 429 never reveals whether a resource exists:

| Action                                                                       | Default         | Also per                |
| ---------------------------------------------------------------------------- | --------------- | ----------------------- |
| Reveal a value (current or historical)                                       | 60 per minute   | variable, 20 per minute |
| Export, value comparison, readiness with values                              | 10 per minute   |                         |
| Import commit                                                                | 10 per minute   |                         |
| Bulk update, delete, restore                                                 | 20 per minute   |                         |
| Rollback                                                                     | 30 per minute   |                         |
| Snapshot restore                                                             | 5 per minute    |                         |
| Grants, revocations, member and role changes, invitations, retention changes | 30 per minute   |                         |
| Password confirmation (step up)                                              | 5 per 5 minutes |                         |

Every 429 carries `Retry-After`. The first refusal of a block is audited
(`secret.access_denied` with `reason: rate_limited`, or `security.rate_limited`).
**Failure policy** with `RATE_LIMIT_STORE=redis`: when Redis is unreachable, general limits
fall back to per instance counting and sensitive actions are refused with 503
`RATE_LIMIT_UNAVAILABLE`. Login attempts are rate limited by Neon Auth, which EnvVault does not
duplicate.

**Authorization at write time.** Import commits, bulk changes, rollbacks and snapshot
restores evaluate the caller's permissions again inside the transaction that writes, with the
same policy functions as the request guard. A revocation committed before that check stops the
write (403, audited with `reason: access_changed`); one committed after it orders after the
write.

**Idempotency.** Mutations accept `Idempotency-Key` (16 to 128 characters). The request
(method, route, query and body) is fingerprinted with an HMAC under the integrity key, never a
plain hash, because bodies can contain values. A retry replays the stored response
(`Idempotent-Replayed: true`); the same key with a different request gets 422; a key whose
first request is still running gets 409. Only successful responses are stored, for 24 hours,
and only on routes whose responses hold no values. Keys are scoped per user.

**Audit integrity.** See [section 7](#7-audit-integrity).

**Input handling.** JSON bodies are limited to 100 KB (imports to twice the configured import
size) and validated by schemas: unknown fields are dropped (retention inputs refuse them),
so a client cannot set server owned values such as owners, revisions or scopes. Malformed JSON
is refused without echoing it.

**Frontend.** Authenticated pages are dynamic and served with
`Cache-Control: private, no-cache, no-store` (checked by Playwright). Values are never part of
server rendered HTML (checked), never written to browser storage, and copied only on request.
Server actions authenticate through the session and the API authorizes every call; Next.js
compares the action request origin with the host. No third party scripts, no raw HTML
injection, generic error boundaries, `poweredByHeader: false`, server function argument
logging off.

## 6. Production keys

Development keyrings are refused in production. A **self managed** keyring
(`pnpm ops keys:init --usage self-managed`) is accepted in production only with
`ENCRYPTION_SELF_MANAGED_ACKNOWLEDGED=true` and only from a file (not an environment
variable), and is refused outside production so production keys do not end up on developer
machines. This makes a small deployment possible; it does **not** make the keys as safe as a
managed KMS. See [key-management.md, section 7](key-management.md#7-self-managed-keys-in-production)
for what it does not protect against.

## 7. Audit integrity

A background pass (every 30 seconds, and `pnpm ops audit:seal`) seals committed audit events
in time order into one chain per workspace (plus `platform` for system events). Each seal is
`HMAC-SHA256(integrity key, chain || position || previous MAC || event)`, with the key in
`INTEGRITY_KEY_FILE`, outside the database. `pnpm ops audit:verify` recomputes every chain
and reports edited, removed, reordered and inserted sealed events, and prints each chain's
head (`chain:seq:mac`) for operators to record elsewhere; `--expect-head` compares against
those copies.

What it does not guarantee:

1. Events are only protected once sealed (up to about 35 seconds after commit).
2. Removing the newest seals together with their events is only detected against a head
   recorded outside the database.
3. Anyone who holds both database owner rights and the integrity key file can rewrite history
   and its seals.
4. Nothing here is a write once store. For stronger guarantees, ship heads (or events) to an
   external append only system.

Retention purges remove whole prefixes of a chain and leave a checkpoint (the last removed
MAC), so what remains still verifies.

## 8. Dependencies and configuration

`pnpm audit:deps` fails on high and critical advisories in production dependencies. There are
no audit exceptions: the `braces` exception (GHSA-vfj7-8cjw-p6xm) was removed on 2026-10-24 once
the audit stopped reporting it.

Updated on 2026-10-24: `next` 16.4.0 to 16.4.1 (critical remote code execution and high denial
of service advisories published 2026-10-14), `@next/eslint-plugin-next` to match, and `vitest`
4.1.11 to 4.1.12 (`@vitest/mocker`, GHSA-qxg6-89mg-rqv8 and GHSA-xp26-3454-mjgp).

Updated on 2026-10-31: `better-auth`, `@better-auth/core` and `@better-auth/passkey` 1.7.7 by
override (critical GHSA-965c-763c-88jm, high GHSA-r4xp-prcw-77qf, low GHSA-44jh-23m7-hpcf).
`@neondatabase/auth` pins 1.7.6 exactly, including in its latest release, 0.7.0-beta, so
upgrading it would not help; remove the overrides once it ships 1.7.7 or later. `qs` 6.16.1 by
override (GHSA-6pq8-jhm2-2vcw, denial of service in Express query strings). Accepted for now:
`minimatch` 10.2.6 (moderate, GHSA-g3hv-75wg-m249; ESLint and Nest CLI tooling, and the fix is a
major version) and `deepmerge` 4.3.1 (low, GHSA-gcqx-w48m-w2h4; the advisory names 4.3.2, which
is not published).

Updated on 2026-12-08, after `pnpm audit` reported 1 critical, 3 high and 9 moderate advisories:

| Package                    | From   | To      | How                                               | Advisories                                                                                                                                   |
| -------------------------- | ------ | ------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `cross-spawn`              | 7.0.6  | 7.1.2   | Direct in `apps/cli`, override for tooling        | Critical GHSA-ghv9-86vm-4v8m, high GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f (command and argument injection through `cmd.exe` on Windows) |
| `effect`                   | 3.20.0 | 3.22.6  | Override                                          | High GHSA-7589-6fvf-x4pw (ReDoS in `Schema.TemplateLiteral`)                                                                                 |
| `next`                     | 16.4.1 | 16.4.6  | Direct in `apps/web` and `examples/nextjs-server` | Seven moderate advisories fixed in 16.4.5 (cache and root parameter disclosure, cookie exposure, image optimizer)                            |
| `@next/eslint-plugin-next` | 16.4.1 | 16.4.6  | Direct in `packages/config`                       | Kept in step with `next`                                                                                                                     |
| `minimatch`                | 10.2.6 | 11.0.10 | Override                                          | Moderate GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4, plus a low advisory in 11.0.6 to 11.0.9                                                |

`cross-spawn` 7.1.2 changes only what it hands to `cmd.exe` on Windows: batch files get their
own quoting, `%VAR%` expansion is stopped, and a command or argument with a line break is
refused with a `TypeError`. EnvVault always spawns with `shell: false`, and `launch` already
reports a spawner that throws as "Could not start". `spawn-windows.test.ts` in `apps/cli` loads
cross-spawn with the platform reported as win32 and checks that escaping. It runs on any
platform and does not execute `cmd.exe`, so a run on a real Windows machine is still owed; CI
has no Windows runner.

`effect` is pinned to 3.20.0 exactly by `@prisma/config` 7.10.0, so the override moves it
inside the same major; Prisma generate, validate, migrate and the database suites pass with
it. `minimatch` crosses a major because no 10.x release is patched. Version 11 keeps its
CommonJS entry and only drops Node 18, which this repository does not support; it is used by
ESLint, typescript-eslint and the Nest CLI, so lint and the API build are its regression test.
Remove each override once its dependents accept the patched version themselves.

After these changes `pnpm audit` reports no advisories at any level, so the `minimatch`,
`deepmerge` and `sprintf-js` findings accepted earlier no longer apply.

Next.js 16.4.1 also made `next dev` and `next build` stop at startup now and then to print an
upgrade notice, with exit code 1. On 16.4.6 the dev server started 8 times out of 8 and the
notice did not appear.

Updated on 2026-12-17: `vite` 8.3.4 to 8.3.7 by override (critical GHSA-p4f5-76q4-ffq7, remote
code execution through a development server exposed to the network). Only Vitest uses it here,
and the production audit reports it because Vitest is an optional peer of Better Auth. EnvVault
never starts a Vite server. Remove the override once Vitest no longer accepts older releases.

`sprintf-js` (moderate) comes from the test only Redis mock and has no patched release.
Fixed by overrides, each inside the same major version: `body-parser` 2.4.0 (Express request
bodies, GHSA-27r3-jxmh-p828), `multer` 2.5.0 (pinned exactly by `@nestjs/platform-express`,
GHSA-q7qp-rjg7-q26m), `undici` 8.12.2 (jsdom, tests only) and `fast-uri` 3.1.9 (Nest CLI, build
only), all published 2026-10-22 to 2026-10-24; `zod` 4.6.6 for the peer Neon Auth's `better-call`
had resolved to 4.5.4 (GHSA-mrhx-c7xc-m3w5, memory exhaustion), `mysql2` 3.24.5 (inside the Prisma CLI under
Neon Auth's adapter; never loaded) and `deepmerge-ts` 8.0.2 (GHSA-ggr8-5vv4-36mx, in Prisma's config loader). The
`deepmerge-ts` fix is a major version, so it was checked against every Prisma command used
here (generate, validate, format, migrate deploy and status, drift); Prisma 7.10.1 ships the
same version, and moving to that Prisma release once it is two weeks old should replace the
override. Secrets are kept out of Git (`.gitignore` covers environment files, keyrings,
recovery keys, backups and integrity keys) and out of images (`.dockerignore`);
`pnpm scan:secrets` and gitleaks run in CI.

## 9. Performance

Measured with `pnpm --filter @envvault/api bench` (synthetic data, local PostgreSQL 18, one
run of each sample; numbers are medians in milliseconds):

| Operation                           | Before | After |
| ----------------------------------- | ------ | ----- |
| Import commit, 500 variables        | 449    | 211   |
| Snapshot of 2000 variables          | 489    | 80    |
| Secret list, page of 50 out of 2000 | 9.6    | 8.9   |
| Environment detail                  | 6.7    | 6.7   |
| Compare 2000 with 2000 (metadata)   | 46     | 46    |
| Readiness on 2000 (metadata)        | 30     | 31    |
| Restore preview, 2000 variables     | 63     | 69    |
| Activity page                       | 7.4    | 7.3   |

The two improvements replace Prisma `createMany` (most of its time was spent per row in the
client) with multi row `INSERT` statements, and a snapshot capture with one
`INSERT ... SELECT` inside the same repeatable read transaction. Local numbers understate
network latency: every authorized request runs about five sequential queries (user, token
cutoff, membership, project, environment), which matters more against Neon and is not yet
batched. New indexes support key rotation queries, unsealed event scans and retention.

## 10. Remaining risks and production blockers

1. **Self managed keys on the application host.** Whoever controls the host or the API
   process can decrypt everything. A managed KMS provider is the main production blocker.
2. **No independent security assessment** has been done.
3. **The deployment was not built or run here** (no container runtime was available). Images,
   Compose file and Caddy configuration are reviewed configuration, not verified deployments.
4. **The Redis store was tested against an in process Redis emulator**, not a Redis server,
   and nothing has been tested with more than one API instance.
5. **Content Security Policy** still allows inline scripts until a nonce based policy is in
   place.
6. **Deletion is logical.** Retention removes rows; copies remain in Neon backups and history
   for Neon's retention period. There is no cryptographic erasure: the same key encryption key
   protects every workspace, so destroying keys cannot target one tenant's data.
7. **Audit integrity limits** in section 7.
8. **Revocation during a request** is checked again before writes, not before reads: a reveal
   that passed authorization completes.
9. The production CSP's `upgrade-insecure-requests` breaks prefetches on the plain http
   Playwright server (`ERR_SSL_PROTOCOL_ERROR`); the landing page test ignores that one error
   instead of weakening the policy.
10. Clipboard contents and downloaded exports are outside EnvVault's control.

## 11. Phase 4A: developer CLI

New attack surfaces: the public device authorization endpoints, CLI tokens on developer
machines, and plaintext values in child process environments and `.env` files.

| Risk                                     | Control                                                                                                                                                                                                                   | Test                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Phishing a CLI approval                  | User code shown in terminal and browser, host and platform shown with a "not verified" warning, approval needs a fresh password confirmation, 10 minute expiry, per user approval limit                                   | `cli-auth.int-spec.ts`                                     |
| Guessing or polling device codes         | 32 random bytes, stored hashed, `SLOW_DOWN`, single use, sensitive rate limit                                                                                                                                             | `cli-auth.int-spec.ts`                                     |
| Stolen CLI token                         | 1 hour access token; route allow list (`CLI_TOKEN_NOT_ALLOWED` elsewhere); refresh rotation with reuse detection that revokes the session; revocation in Security settings, on sign out everywhere and on password change | `cli-auth.int-spec.ts`, `cli-process.int-spec.ts`          |
| Tokens at rest                           | Hashes only in the database; OS credential store on the client; file store only on explicit opt in, mode `0600`, refused when readable by others                                                                          | `credentials.test.ts`, `cli-process.int-spec.ts`           |
| Bulk retrieval through the runtime route | Separate `secret:runtime` permission, no inheritance into protected environments, step up, per user and per environment limits, 2000 values and 1 MiB ceilings, audit before return, `no-store`                           | `cli-auth.int-spec.ts`                                     |
| Values leaking from the CLI              | No shell, values only in the child environment, counts but never values printed, error messages reduced to API codes and categories, no values in arguments                                                               | `run.test.ts`, `errors.test.ts`, `cli-process.int-spec.ts` |
| `.env` files in the wrong place          | `pull` needs `secret:export`, refuses published and shipped directories, paths outside the project and world writable directories, writes `0600` atomically, adds the file to `.gitignore`, asks before replacing         | `pull.test.ts`, `cli-process.int-spec.ts`                  |
| Talking to the wrong API                 | `https` required except on loopback; protocol version check through `GET /api/v1/meta` before sign in                                                                                                                     | `config.test.ts`, `client.test.ts`                         |

Remaining risks:

1. A child process, the same operating system user and administrators can read values
   injected by `envvault run`; Node.js cannot erase strings from memory.
2. A compromised developer machine can use the CLI session until it expires or is revoked.
3. The reference deployment does not publish the API (section 2); CLI use against it needs
   an HTTPS route to the API, which has not been designed or reviewed yet.
4. Device and session tables are cleaned only by expiry checks; no purge job removes old
   rows yet.
5. Windows behaviour (credential manager, signals, file ACLs) is covered by unit tests only.
6. No real Windows run. `spawn-windows.test.ts` simulates Windows on other platforms: it
   reports the platform as win32 to cross-spawn and checks the command line it builds, but
   `cmd.exe` never executes it. Nobody has run the CLI or its tests on a Windows machine, and CI
   has no Windows runner. Recorded on 2026-12-08 with the cross-spawn 7.1.2 upgrade.
7. On Windows, `envvault run` and `envvault docker` refuse a command or argument that contains
   a line break when the target is a batch file or needs `cmd.exe`. The person sees
   `Could not start <command>.` and nothing is spawned. The message does not say why.

## 12. Phase 4B: machine identities

New attack surfaces: long lived service credentials in CI systems, the public token exchange,
and grants that give automation access to environments.

| Risk                                                     | Control                                                                                                                                                                                                                 | Test                                                                           |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Credential theft from the database                       | Only an HMAC-SHA256 digest under the integrity key is stored, bound to the lookup id; constant time verification; digest immutable                                                                                      | `machine-identities.int-spec.ts`, `access.test.ts` (database)                  |
| Forging credentials with database write access           | The digest needs the integrity key, which is not in the database                                                                                                                                                        | design (`machine-tokens.ts`)                                                   |
| Credential leaks in logs and output                      | Shown once; `no-store`; never retried automatically; never in audit metadata; the CLI has no credential argument and strips it from child processes; scanners know the `evv_sk_` and `evv_mt_` formats                  | `machine-identities.int-spec.ts`, `cli-machine.int-spec.ts`, `machine.test.ts` |
| Long lived bearer credential reuse                       | Accepted only by the exchange; access tokens last 15 minutes and are checked again on every request; revocation, disabling and expiry stop the next request                                                             | `machine-identities.int-spec.ts`                                               |
| Privilege escalation through machines                    | Machines hold only metadata and runtime permissions; grants need the granter's own permissions on that environment, `environment:protect` for protected ones and step up; no inheritance from creators or project roles | `machine-identities.int-spec.ts`, `access.test.ts` (shared)                    |
| Cross tenant use                                         | Identity, credential, token and grant are tied by composite foreign keys to one workspace and project; environment ids from elsewhere answer 404                                                                        | `machine-identities.int-spec.ts`, `access.test.ts` (database)                  |
| Machine tokens on people's routes and the reverse        | The global authentication guard separates them (`MACHINE_TOKEN_NOT_ALLOWED`, `MACHINE_TOKEN_REQUIRED`, `SERVICE_CREDENTIAL_NOT_ACCEPTED`)                                                                               | `machine-identities.int-spec.ts`                                               |
| Guessing and flooding                                    | 95 bit lookup ids and 256 bit secrets; exchanges limited per credential and per address; runtime loads per identity and environment; refusals audited once per minute and reason                                        | `machine-identities.int-spec.ts`                                               |
| Issuing a credential that reaches what the issuer cannot | Issuing and rotating need the issuer's own permissions on every environment the credential reaches (`GRANT_EXCEEDS_AUTHORITY`, audited as `service_credential.refused`); found in the Phase 4B review and fixed         | `machine-identities.int-spec.ts`                                               |
| Concurrent rotation                                      | Unique `rotated_from_id`: a credential is replaced at most once                                                                                                                                                         | `machine-identities.int-spec.ts`                                               |

Remaining risks:

1. Access tokens are bearer tokens: one stolen from a running job works until it expires (at most
   15 minutes) or is revoked. There is no request signing or token binding.
2. A credential stolen from a CI secret store works until it is revoked or expires; EnvVault cannot
   detect use from an unexpected place beyond the activity log.
3. CI systems other than GitHub Actions must store a credential (GitHub OIDC arrived in Phase 5A, section 13).
4. Without `INTEGRITY_KEY_FILE` (development) credentials stop working at restart; removing an old
   integrity key invalidates every credential it signed.
5. Expired access token rows are not purged yet.
6. Next.js was upgraded from 16.4.0 to 16.4.1 for the critical and high advisories of
   2026-10-14 (see section 8).

## 13. Phase 5A: GitHub Actions OIDC

New attack surfaces: a public endpoint accepting identity tokens from an
external issuer, trust bindings that decide which workflows may act as a
machine identity, and a JavaScript action that runs inside customers'
workflows. Threat model: [integrations/ci-security.md](integrations/ci-security.md).

| Risk                                        | Control                                                                                                                                                                                         | Test                                          |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Forged, altered or unsigned tokens          | `jose` verification against the allowlisted issuer's JWKS; RS256 or ES256 only; issuer, `exp`, `nbf`, `iat`, lifetime and claims checked before use                                             | `oidc.int-spec.ts`                            |
| Untrusted issuers or key locations          | Exact issuer allowlist (`OIDC_TRUSTED_ISSUERS`); JWKS only from the issuer's discovery document on its own origin; no URL built from token content; http only for loopback with `NODE_ENV=test` | `oidc.int-spec.ts`, `env.ts` validation       |
| Audience confusion                          | Exactly one `aud`, equal to the binding's audience                                                                                                                                              | `oidc.int-spec.ts`                            |
| Replay                                      | `jti` accepted once while valid, in the shared limit store; refused when the store is down                                                                                                      | `oidc.int-spec.ts`                            |
| Fork and pull request access                | `pull_request_target` refused by schema, database and evaluator; `pull_request` only when named; never for protected environments                                                               | `oidc-policy.test.ts`, `oidc.int-spec.ts`     |
| Workflow substitution, renamed repositories | Numeric repository and owner ids decide; workflow path read only from the token's own repository; reusable workflows by exact ref                                                               | `oidc-policy.test.ts`, `oidc.int-spec.ts`     |
| Bindings that widen access                  | Only granted environments; creator's own permissions required; step up; strict conditions for protected environments, checked again at every exchange                                           | `oidc.int-spec.ts`                            |
| Cross workspace and project use             | Composite foreign keys tie bindings to the identity's project; searches scoped by workspace, project or binding; tokens limited to binding environments                                         | `oidc.int-spec.ts`                            |
| Revocation                                  | Disabling a binding stops issued tokens on the next request; deleting revokes the credential and its tokens                                                                                     | `oidc.int-spec.ts`                            |
| Values in CI logs and files                 | Action masks every value, each line and its JSON form before the command; no outputs, `GITHUB_ENV` or files; runner credentials removed from the child; dangerous names refused                 | `action.test.ts`, `github-action.int-spec.ts` |
| Identity provider outage                    | Fail closed with `OIDC_PROVIDER_UNAVAILABLE`                                                                                                                                                    | `oidc.int-spec.ts`                            |
| Flooding                                    | Per address and per repository limits; refusals audited once per minute per binding and reason                                                                                                  | `oidc.int-spec.ts`                            |

Remaining risks:

1. Not validated against live GitHub in automated tests; follow the manual
   validation steps in [integrations/github-actions.md](integrations/github-actions.md#10-manual-validation-on-github).
2. Replay protection holds per instance only without Redis.
3. A key removed from the issuer's JWKS stays trusted for up to 10 minutes.
4. Commands run by the action can read and leak the values they receive;
   masking matches exact strings only.
5. Docker isolated runner tests were not run in this phase (no Docker daemon).

## 14. Phase 5B: deployment integrations

New surfaces: a stored provider token, values copied outside EnvVault's
encryption boundary, an outbound client to Vercel, and Docker helpers.

| Risk                                                           | Control                                                                                                                                                               | Test                                                |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Provider token theft from the database                         | Envelope encrypted with the workspace keyring, own AAD domain and data key purpose, bound to workspace and connection; never returned or logged; erased on disconnect | `secret-cipher.test.ts`, `integrations.int-spec.ts` |
| Integration managers reading values                            | Sync needs `secret:read` and `secret:export` on the environment; preview shows keys only                                                                              | `integrations.int-spec.ts`                          |
| Overwriting or deleting Vercel variables EnvVault does not own | Only managed variables are changed or removed; unmanaged and shared ones need explicit overwrite or are never touched; removal is opt in                              | `sync-plan.spec.ts`, `integrations.int-spec.ts`     |
| Stale confirmation                                             | Runs carry the preview's plan hash; any change refuses the run                                                                                                        | `integrations.int-spec.ts`                          |
| Partial writes                                                 | One variable per request, outcome per key, managed state recorded per write, safe retry; no atomicity claimed                                                         | `integrations.int-spec.ts`                          |
| Concurrent runs                                                | Unique partial index: one queued or running job per mapping; stale jobs released after 15 minutes                                                                     | `integrations.int-spec.ts`                          |
| Protected and Production targets                               | Explicit confirmation required by the API; direct grants for protected exports                                                                                        | `integrations.int-spec.ts`                          |
| Provider errors leaking values                                 | Fixed error codes only; provider bodies never stored or shown; job summaries hold keys and outcomes                                                                   | `integrations.int-spec.ts`                          |
| Values on command lines or in images                           | `envvault docker run` passes `--env KEY` only; values travel in the docker CLI environment; Dockerfile guidance forbids `ARG`, `ENV` and build args for secrets       | `docker.test.ts`, `cli-docker.int-spec.ts`          |
| Values redirecting Docker                                      | `DOCKER_*`, `COMPOSE_*`, `BUILDKIT_*`, loader and path variables are never passed                                                                                     | `docker.test.ts`, `cli-docker.int-spec.ts`          |
| Workers running on revoked access                              | Example workers stop at the next refresh after revocation and fail closed at startup                                                                                  | `cloud-runtime.int-spec.ts`                         |

Remaining risks:

1. Values in Vercel are outside EnvVault's control; revoking access in EnvVault
   does not remove copies already in Vercel or in running deployments.
2. A Vercel token reaches every project of its team; Vercel offers no project
   scoped tokens.
3. Integration credentials are not yet covered by the key rewrap tooling
   (`pnpm ops rewrap`); after a keyring rotation they keep working (old key
   versions stay for decryption) but are not re-wrapped.
4. Not tested against the live Vercel API or a real Docker daemon; see the
   manual acceptance steps in [integrations/vercel.md](integrations/vercel.md)
   and [integrations/docker.md](integrations/docker.md).

## 15. Phase 6: approvals, temporary access and sharing

New surfaces: proposals holding encrypted values before review, a second path to plaintext
(share retrieval, two routes of which are public), expiring grants, and free text comments.

| Risk                                                | Control                                                                                                                                  | Test                                                 |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Self approval                                       | Refused by the service and by a trigger, also for named reviewers                                                                        | `collaboration.int-spec.ts`, `collaboration.test.ts` |
| One reviewer counted twice                          | Unique index per request, reviewer and revision; approvals counted per distinct eligible reviewer                                        | both                                                 |
| Approving one proposal, applying another            | Decisions carry revision and digest; a trigger refuses any other; edits create a revision and drop approvals; digest recomputed at apply | both                                                 |
| Approval by someone who lost access                 | Eligibility recomputed for every counted approval at apply; lapsed approvals return the request to review                                | `collaboration.int-spec.ts`                          |
| Admin bypassing review through role                 | Direct write gate has no role exception; `change_request:apply` is data plane                                                            | `collaboration.int-spec.ts`                          |
| Applying twice, or two appliers racing              | Row lock plus the `APPROVED` to `EXECUTING` transition; terminal states have no exits (trigger)                                          | both                                                 |
| Applying over newer changes                         | `expectedRevision` per item; mismatch makes the request `CONFLICTED` and writes nothing                                                  | `collaboration.int-spec.ts`                          |
| Partial apply                                       | All items and the final state commit in one transaction                                                                                  | `collaboration.int-spec.ts`                          |
| Values in requests, audit, notifications or logs    | Values encrypted on arrival; responses, summaries, audit metadata and notifications built from metadata only                             | `collaboration.int-spec.ts` (scans every table)      |
| Stored XSS through titles or comments               | Plain text only, control characters refused, rendered as text by React, no HTML sink                                                     | `collaboration.int-spec.ts`, Playwright              |
| Mentions used to probe membership or leak a request | Only people who can already see the environment can be mentioned                                                                         | `collaboration.int-spec.ts`                          |
| Temporary access outliving its term                 | Expiry evaluated on every request by the existing policy code; sweep is housekeeping only; expiry immutable                              | both                                                 |
| Temporary access used to escalate                   | Grantor needs the permissions of a permanent grant; no self grant; DENY wins; maximum lifetime enforced by the server                    | `collaboration.int-spec.ts`                          |
| Share token theft from the database                 | Only a SHA-256 digest of a 256 bit token is stored; the token is returned once                                                           | both                                                 |
| Share token in logs or referrers                    | Token travels in the URL fragment and in request bodies, never in a path or query                                                        | `collaboration.int-spec.ts`                          |
| Retrieving more often than allowed                  | One conditional `UPDATE` takes a retrieval; a check constraint caps the count                                                            | both (concurrent retrievals)                         |
| Share outliving its creator's access                | Creator's `secret:read` and `secret:share` rechecked at every retrieval                                                                  | `collaboration.int-spec.ts`                          |
| Share routes as an existence oracle                 | Every refusal is `404 SHARE_NOT_AVAILABLE`; `inspect` returns no names                                                                   | `collaboration.int-spec.ts`                          |
| Guessing tokens or share ids                        | 256 bit tokens; rate limits per client address, per user and per share                                                                   | `collaboration.int-spec.ts`                          |
| Cross tenant ids in any route                       | Scoped lookups by workspace, project and environment; composite foreign keys                                                             | both                                                 |
| Cached plaintext                                    | `Cache-Control: no-store` on every Phase 6 route                                                                                         | `collaboration.int-spec.ts`                          |

Remaining risks:

1. Comments are stored as plain text and are not scanned. A value pasted into a comment is
   readable by everyone who can see the request and is kept in backups. The form warns; nothing
   prevents it.
2. A recipient can copy a retrieved value. Revoking a share does not rotate the secret.
3. An anonymous link is a bearer credential for its lifetime (at most 24 hours and 3 uses).
4. A snapshot restore requested through review commits separately from the record of its
   outcome; a crash between the two leaves the request `FAILED` although the restore happened.
5. Deciding a request does not need step up. Applying on a protected environment does.
6. Project admins can review on protected environments. Separation rests on the requester
   check and on `change_request:apply` needing a direct grant.

## 16. Phase 7: lifecycle, rotation and security monitoring

New surfaces: a worker that changes credentials without a person present, calls to credential
issuers, replacements held encrypted between creation and storage, and alerts derived from the
audit log.

| Risk                                                       | Control                                                                                                                    | Test                                                  |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Old credential revoked before the new one works            | Revocation is the last step, only after a `VALID` validation, storage, synchronisation of every target and activation      | `lifecycle.int-spec.ts`                               |
| Bad replacement stored                                     | A replacement that is not `VALID` is never stored; the secret keeps its version                                            | `lifecycle.int-spec.ts`                               |
| Credential created twice after a lost response             | Creation is repeated only where the provider deduplicates or the orphan was found and revoked; otherwise `NEEDS_ATTENTION` | `lifecycle.int-spec.ts`                               |
| Two rotations of one credential                            | Partial unique index over active rotations; scheduled slots carry a unique idempotency key                                 | `lifecycle.int-spec.ts`, `lifecycle.test.ts`          |
| Two workers running one rotation                           | Claim with `SKIP LOCKED`, lease, every write conditional on the lease                                                      | both                                                  |
| Worker dies mid step                                       | In flight mark per attempt; recovery retries repeatable steps and stops on unrepeatable ones                               | `lifecycle.int-spec.ts`                               |
| Timer bypassing approval on a protected environment        | Scheduled rotations there always wait for approval; the worker verifies the approved change request itself                 | `lifecycle.int-spec.ts`                               |
| Rotation row forced to `QUEUED` in the database            | The worker reads the change request (kind, `APPLIED`, workspace, payload naming the rotation) before any step              | `lifecycle.int-spec.ts`                               |
| Self approved rotation                                     | Phase 6 rules apply: requester cannot review; `apply` is refused for this kind                                             | `lifecycle.int-spec.ts`                               |
| Requester lost access while the rotation waited            | Access read again at the start of every attempt                                                                            | `lifecycle.int-spec.ts`                               |
| Rotation used to read or replace a value without the right | `secret:rotate` returns no value; a manual value needs `secret:write` too; refusals are audited                            | `lifecycle.int-spec.ts`                               |
| Rotation used to export to a target without the right      | Targets need the requester's `secret:read` and `secret:export`; targets of another environment are refused                 | `lifecycle.int-spec.ts`                               |
| SSRF through provider settings                             | Settings are a flat map validated per adapter; unknown keys are refused; no field holds a URL or host                      | `lifecycle.int-spec.ts`, `lifecycle.test.ts` (shared) |
| Values in rotations, audit, alerts, notifications or logs  | Replacements are sealed on arrival; metadata holds ids, names, numbers and codes; provider errors never reach a record     | `lifecycle.int-spec.ts` (scans every table)           |
| Staged replacement left behind                             | Cleared in the storing transaction; a constraint refuses a failed or cancelled rotation that still holds one               | `lifecycle.test.ts`                                   |
| Key version retired while a staged replacement needs it    | `keys:retire` counts staged replacements per key version and refuses                                                       | `key-operations.int-spec.ts`                          |
| Invented expiry dates                                      | Expiry comes only from a person or a provider; a missing date is `UNKNOWN`; SQL and shared code are compared               | `lifecycle.test.ts` (both packages)                   |
| Automatic rotation switched on by accident                 | Off by default; a constraint allows it only for managed policies; turning it on needs `secret:rotate`                      | both                                                  |
| Outage from a provider without overlap                     | Needs explicit `acceptDowntime`; never started by the schedule                                                             | `lifecycle.int-spec.ts`                               |
| Alert floods                                               | One alert per dedupe key (unique index); signals keyed by window; notifications deduplicated                               | both                                                  |
| Automatic punishment from a weak heuristic                 | Alerts change nothing: no revocation, block or rotation follows from one                                                   | `lifecycle.int-spec.ts`                               |
| Cross tenant alerts, policies and rotations                | Scoped lookups; composite foreign keys; `404` outside the caller's workspace                                               | both                                                  |
| Mock provider reachable in production                      | Disabled when `NODE_ENV` is `production`; policies naming it are refused                                                   | `providers.spec.ts`                                   |

Remaining risks:

1. No adapter for a real issuer exists. Managed rotation was exercised against the mock
   provider only, so the framework's behaviour against real provider failures is untested.
2. Manual rotation trusts the person: the replacement is not validated and the previous
   credential is not revoked by EnvVault.
3. Adoption of a rotated value by running applications is not verified. `SYNCED` means the
   deployment provider accepted the write.
4. A synchronisation job copies its whole mapping, so a rotation can carry unrelated pending
   changes of the environment to the target.
5. A scheduled rotation runs in the name of the person who last edited the policy. When that
   person leaves, the schedule stops and raises an alert until someone else saves the policy.
6. Detection rules are simple counters per actor with default thresholds that were not
   calibrated on real usage. They will produce false positives and miss coordinated activity.
7. The lifecycle worker runs inside the API process. A long provider call holds one of its
   concurrency slots; there is no separate worker deployment yet.
8. An expiry typed by a person is not checked against the issuer.
9. Verifying a managed credential decrypts it inside the API to hand it to the adapter. An
   adapter for a real issuer must be reviewed for what it sends and logs.
