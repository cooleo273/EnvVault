# Public beta on free tiers

How to run a public, free, non commercial EnvVault beta at no cost: the web app on Vercel,
the API on a free host (Render, or a virtual machine you control), PostgreSQL on Neon. This is a variant of
[deployment.md](deployment.md), which keeps the web app on the same host as the API.

> **Status.** Nothing here has been deployed. The Compose file, the Caddy configuration and
> the Vercel settings are reviewed configuration. The web build command in section 7 was run
> locally; the container images were not built (no container runtime on the development
> machine). Treat the first deployment as the staging pass.

## 1. What this beta can and cannot promise

1. **No uptime guarantee.** One API process, no failover, and on Render it sleeps when idle. Say so on the
   landing page and in the README before inviting anyone.
2. **Self managed keys on the API host.** The platform keyring is a file held by the API
   host. Whoever controls that host can decrypt every workspace; on Render that includes
   Render. This is risk 1 in
   [security-hardening.md, section 10](security-hardening.md#10-remaining-risks-and-production-blockers)
   and it stays open. See section 3 for why OpenBao is not used yet.
3. **No independent security assessment** has been done. Tell users not to store secrets
   whose exposure they could not absorb.
4. **Free tiers change.** Every limit in section 2 was read on 2026-12-14. Read the
   provider's own page again on the day you sign up.
5. **Non commercial only.** Vercel's free plan forbids commercial use. Charging money,
   showing ads or taking sponsorship on the site means moving to a paid plan first.

## 2. Topology and limits

```
Browser ──► Vercel (Next.js) ──https──► API host ──► Neon (TLS)
CLI, SDK, GitHub Action ───https──────►    └─► key files (read only)
```

The API host is one of two things. Section 5 covers Render, which needs no payment card.
Section 6 covers a virtual machine you control, which is the stronger setup.

| Piece      | Where                        | Limit read on 2026-12-14                                              |
| ---------- | ---------------------------- | --------------------------------------------------------------------- |
| Web        | Vercel Hobby                 | Personal, non commercial use; paused when included usage runs out     |
| API, A     | Render free web service      | 0.1 CPU, 512 MB, 750 hours a month, sleeps after 15 idle minutes      |
| API, B     | Oracle Cloud Always Free ARM | Reported as 2 CPUs and 12 GB since mid 2026; idle machines reclaimed  |
| PostgreSQL | Neon Free                    | 100 compute hours per project per month, 1 GB, sleeps after 5 minutes |

What each API host means for the service:

| Question                          | Render free                                   | Own virtual machine              |
| --------------------------------- | --------------------------------------------- | -------------------------------- |
| Payment card at sign up           | No, per Render's pages                        | Yes, for identity                |
| Always on                         | No. Sleeps after 15 minutes without a request | Yes, until reclaimed as idle     |
| First request after sleep         | About a minute                                | Immediate                        |
| Background workers                | Paused while asleep; they catch up on wake    | Always running                   |
| Who can read the platform keyring | You and Render                                | You                              |
| Neon compute hours                | Neon sleeps when the API sleeps               | Never sleeps; see the note below |

Notes:

1. **A sleeping API looks like an outage to the web app.** The overview's status probe
   waits 2 seconds and then reports "API unreachable", and the first pages after a sleep
   can fail until the API is up. Check this in the staging pass and decide whether the beta
   notice should mention it. Rotations, sync jobs, expiry warnings and audit sealing run
   late by however long the service slept; expiry itself is computed on every read and does
   not depend on the workers.
2. **On a machine that never sleeps, Neon never sleeps either.** The workers poll every 5 to
   30 seconds, about 730 compute hours a month at the smallest size against 100 included.
   Check Neon's usage page after two days. The remedy is longer poll intervals
   (`INTEGRATION_WORKER_POLL_SECONDS`, `MAINTENANCE_POLL_SECONDS`,
   `LIFECYCLE_WORKER_POLL_SECONDS`, `COLLABORATION_SWEEP_SECONDS`,
   `AUDIT_SEAL_INTERVAL_SECONDS`); that trade has not been measured.
3. **Memory.** The API peaked at 281 MB on a development machine (production mode, local
   keyring, light requests). That fits in 512 MB without much room. `NODE_OPTIONS` in
   section 5 caps the heap so the process collects garbage before the platform kills it.
4. **All browser traffic reaches the API from Vercel's addresses.** `RATE_LIMIT_MAX` (per
   client address) is therefore shared by every web user, as described in
   [deployment.md, section 7](deployment.md#7-scaling-beyond-one-host). The per user limits
   are the real control.

## 3. Key provider: the local keyring, for now

The API refuses to start with `NODE_ENV=production` and `ENCRYPTION_PROVIDER=openbao`. That
is decision 1 of [design/key-management.md, section 17](design/key-management.md#17-decisions):
OpenBao ships for development and CI until a staging deployment and an independent review
exist. This guide does not change that.

The beta therefore runs `ENCRYPTION_PROVIDER=local` with
`ENCRYPTION_SELF_MANAGED_ACKNOWLEDGED=true`, as [deployment.md](deployment.md) describes.
On Render the keyring and the integrity key are stored as Render secret files, so Render
holds a copy of the key that decrypts every workspace. Say so in the beta notice.

OpenBao needs a host that keeps data and can be unsealed by hand, which a free Render
service is not. Moving to it later means moving the API to a machine you control first,
then `keys:migrate`, which rewraps keys and never touches secret values.

## 4. Accounts to create

Only the operator creates these. None needs a paid plan.

1. Neon: a **production** branch with Neon Auth enabled on it. Never reuse the Develop
   branch, its users or its keys.
2. Render: a free account, connected to this repository. Or, for section 6, an Oracle Cloud
   Always Free ARM instance and a free DNS name for it.
3. Vercel: a Hobby account, with this repository imported.

## 5. API on Render

### Keys, on the operator's own machine

Create the key files outside the repository, with the production settings exported in that
shell only (never in the repository's `.env`, which the development servers read):

```bash
mkdir -m 0700 ~/envvault-production-keys
pnpm ops keys:init --out ~/envvault-production-keys/keyring.json
pnpm ops integrity:init-key --out ~/envvault-production-keys/integrity.json
```

Then make the recovery key and the first keyring backup as in
[operational-runbook.md, section 1](operational-runbook.md#1-initial-key-setup). The backup
command records an audit event, so it prints the database it writes to: stop if that line
does not name the production host. Store the recovery key and the backup in two different
places, neither of them Render, Vercel, Neon or this repository.

### Database

From the same machine, with `DIRECT_URL` naming the production branch in that shell:

```bash
pnpm db:migrate --database-host <production host>
pnpm db:sync-catalog --database-host <production host>
```

Both print the host first and refuse a host that does not match the flag. Do not seed.

### The service

Create a **Web Service** from this repository with these settings:

| Setting           | Value                                                     |
| ----------------- | --------------------------------------------------------- |
| Language          | Docker                                                    |
| Dockerfile Path   | `infrastructure/deployment/docker/api.render.Dockerfile`  |
| Docker Context    | `.` (the repository root)                                 |
| Instance Type     | Free                                                      |
| Health Check Path | `/api/v1/health`                                          |
| Auto Deploy       | Off. A release is a deliberate step, after its migrations |

Secret files (Render mounts them under `/etc/secrets`; the image's entrypoint copies them to
`/run/envvault/keys` for the service user and then drops root):

| File name        | Contents                                    |
| ---------------- | ------------------------------------------- |
| `keyring.json`   | `~/envvault-production-keys/keyring.json`   |
| `integrity.json` | `~/envvault-production-keys/integrity.json` |

Environment variables:

| Variable                                              | Value                                               |
| ----------------------------------------------------- | --------------------------------------------------- |
| `PORT`                                                | `4000` (tells Render which port the API listens on) |
| `DATABASE_URL`                                        | Pooled connection string of the production branch   |
| `NEON_AUTH_BASE_URL`                                  | Auth URL of the production branch                   |
| `CORS_ORIGINS`, `APP_BASE_URL`, `AUTH_TRUSTED_ORIGIN` | `https://<name>.vercel.app`                         |
| `ENCRYPTION_PROVIDER`                                 | `local`                                             |
| `ENCRYPTION_KEYRING_FILE`                             | `/run/envvault/keys/keyring.json`                   |
| `ENCRYPTION_SELF_MANAGED_ACKNOWLEDGED`                | `true`                                              |
| `INTEGRITY_KEY_FILE`                                  | `/run/envvault/keys/integrity.json`                 |
| `TRUST_PROXY`                                         | `true`                                              |
| `NODE_OPTIONS`                                        | `--max-old-space-size=320`                          |

`RATE_LIMIT_STORE` stays at its default, `memory`: there is one instance, and the API logs a
warning saying so. Counters reset when the service restarts or wakes.

Then: `curl https://<service>.onrender.com/api/v1/health/ready` must answer 200 and report
the database and the keys as up.

Two things to confirm on the first deployment, because they could not be tested without a
container runtime:

1. The service log shows no permission error for the key files. Community reports say
   Render's secret files are readable by root only, which is what the entrypoint is for.
2. With `TRUST_PROXY=true` the API trusts one proxy hop. Behind Render's edge that address
   may be Render's own, which makes the per address limit a shared one. That is safe (it
   cannot be forged by a caller) but coarse.

## 6. API on a virtual machine you control

The alternative to section 5. On an Oracle Cloud Always Free ARM instance (Ubuntu LTS), as
an operator with sudo:

1. Point a host name at the instance's public address. Without a paid domain, use a free
   dynamic DNS name; Let's Encrypt will not issue a certificate for a bare address.
2. Install Docker Engine and the Compose plugin from Docker's own repository.
3. Open ports 80 and 443 twice: in the Oracle network security list, and in the instance's
   own firewall. Oracle's Ubuntu images are known to block everything but SSH by default.
4. Clone the repository at the release tag and build the images (about 10 to 20 minutes on
   2 ARM CPUs, not measured):

   ```bash
   docker build -f infrastructure/deployment/docker/api.Dockerfile --target runtime -t envvault-api .
   docker build -f infrastructure/deployment/docker/api.Dockerfile --target migrate -t envvault-api-migrate .
   ```

5. Create the key directory and the Redis password:

   ```bash
   sudo install -d -o 10001 -g 10001 -m 0700 /srv/envvault/keys
   openssl rand -hex 32 | sudo install -o 999 -g 999 -m 0400 /dev/stdin /srv/envvault/redis-password
   ```

6. Fill in `infrastructure/deployment/env/api.env` and `migrate.env` from their examples
   (mode 0600), with `TRUST_PROXY=true` and the Vercel origin in `CORS_ORIGINS`,
   `APP_BASE_URL` and `AUTH_TRUSTED_ORIGIN`.
7. Create the keys with the operator tool in a one off container (key directory mounted
   read write for this step only), then lock the files:

   ```bash
   OPS="docker run --rm --user 10001:10001 --env-file infrastructure/deployment/env/api.env \
     -v /srv/envvault/keys:/run/envvault/keys envvault-api node dist/ops/main.js"
   $OPS keys:init --out /run/envvault/keys/keyring.json
   $OPS integrity:init-key --out /run/envvault/keys/integrity.json
   sudo chmod 0400 /srv/envvault/keys/*.json
   ```

   Make the recovery key and the first backup as in
   [operational-runbook.md, section 1](operational-runbook.md#1-initial-key-setup) and move
   both off the instance at once.

8. Apply migrations, synchronise the built in roles from a trusted machine, and start:

   ```bash
   docker compose -f infrastructure/deployment/compose.api-host.yml --profile migrate run --rm migrate
   API_DOMAIN=<api host name> ACME_EMAIL=<operator email> \
     docker compose -f infrastructure/deployment/compose.api-host.yml up -d
   ```

9. From outside: `curl https://<api host name>/api/v1/health/ready` must answer 200.

## 7. Web on Vercel

Project settings:

| Setting        | Value                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------- |
| Root Directory | `apps/web`                                                                                |
| Build Command  | From [apps/web/vercel.json](../apps/web/vercel.json): builds the workspace packages first |
| Node.js        | 22                                                                                        |

Environment variables, Production scope only:

| Variable                  | Value                                              | Secret |
| ------------------------- | -------------------------------------------------- | ------ |
| `NEXT_PUBLIC_API_URL`     | `https://<api host name>`                          | No     |
| `APP_BASE_URL`            | `https://<name>.vercel.app`                        | No     |
| `NEON_AUTH_BASE_URL`      | Auth URL of the production branch                  | No     |
| `NEON_AUTH_COOKIE_SECRET` | `openssl rand -base64 32`, generated for this beta | Yes    |

`API_INTERNAL_URL` stays unset: the web server reaches the API at its public address.

The contact page shows its form only when these two are also set. Without them it says the
form is not switched on.

| Variable           | Value                                                        | Secret |
| ------------------ | ------------------------------------------------------------ | ------ |
| `RESEND_API_KEY`   | API key from a free Resend account, sending access only      | Yes    |
| `CONTACT_EMAIL_TO` | Address that receives the messages; never shown to a visitor | Yes    |

No sending domain is verified, so messages leave from Resend's shared test sender, which
delivers only to the address that owns the Resend account. `CONTACT_EMAIL_TO` must be that
address. The free plan allows 100 emails a day (checked 2026-12-15).

Then, in the Neon console, add `https://<name>.vercel.app` to the trusted domains of Neon
Auth on the production branch. Sign up and password reset fail until this is done.

Turn off Vercel preview deployments for this project, or give previews no environment
variables. A preview build of an unreviewed branch must not hold the production cookie
secret.

## 8. Backups and routine

| What           | How                                                             | When                        |
| -------------- | --------------------------------------------------------------- | --------------------------- |
| Keyring backup | `keyring:backup`, kept off the API host                         | After setup, every rotation |
| Recovery key   | Offline, in a different place from the backups                  | Once                        |
| Integrity key  | Kept off the API host with the keyring backup                   | After setup, every rotation |
| Backup check   | `keyring:verify-backup --against-database`                      | Monthly                     |
| Audit chain    | `audit:verify`, heads recorded outside the database             | Daily                       |
| Database       | Neon's own history on the free plan; check its retention window | Continuous                  |

Losing the key files without a keyring backup and its recovery key means every stored value
is unreadable for good. No copy of either may sit in the repository, in Vercel or in Neon.

## 9. Before announcing

1. Run the staging pass on these same hosts with synthetic data: sign up, create a
   workspace, add and reveal a value, `envvault login` and `envvault run` from a laptop,
   restart the stack and reveal again.
2. Leave the service idle for 20 minutes, then open the web app: note how long the first
   page takes and what the visitor sees while the API wakes.
3. Restore the keyring backup into a scratch directory and verify it against the database.
4. Add the beta notice of section 1 to the landing page and the README.
5. Decide who answers when the API is down, and where users see its status.

## 10. Not verified

1. Neither image has been built, and the Render entrypoint has not run in a container.
2. The operator tool has not been run from the runtime image as in section 6.
3. Nothing has been deployed to Vercel; the project settings follow its documentation for
   monorepos.
4. Neon compute use with the workers running has not been measured, nor has the API's
   memory under real load.
5. Email: `EMAIL_PROVIDER` only supports `none`, so workspace invitations are not emailed and
   the product says so. Verification and reset emails come from Neon Auth; its sending limits
   on the free plan were not checked.
