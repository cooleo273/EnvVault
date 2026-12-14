# Public beta on free tiers

How to run a public, free, non commercial EnvVault beta at no cost: the web app on Vercel,
the API on one free virtual machine, PostgreSQL on Neon. This is a variant of
[deployment.md](deployment.md), which keeps the web app on the same host as the API.

> **Status.** Nothing here has been deployed. The Compose file, the Caddy configuration and
> the Vercel settings are reviewed configuration. The web build command in section 7 was run
> locally; the container images were not built (no container runtime on the development
> machine). Treat the first deployment as the staging pass.

## 1. What this beta can and cannot promise

1. **No uptime guarantee.** One virtual machine, one API process, no failover. Say so on the
   landing page and in the README before inviting anyone.
2. **Self managed keys on the API host.** The platform keyring is a file on the virtual
   machine. Whoever controls that machine can decrypt every workspace. This is risk 1 in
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
Browser ──► Vercel (Next.js) ──https──► Caddy ──► api:4000 ──► Neon (TLS)
CLI, SDK, GitHub Action ───https──────► (VM)        ├─► redis:6379
                                                     └─► /run/envvault/keys (read only)
```

| Piece         | Where                        | Limit read on 2026-12-14                                              |
| ------------- | ---------------------------- | --------------------------------------------------------------------- |
| Web           | Vercel Hobby                 | Personal, non commercial use; paused when included usage runs out     |
| API and Redis | Oracle Cloud Always Free ARM | Reported as 2 CPUs and 12 GB since mid 2026; idle machines reclaimed  |
| PostgreSQL    | Neon Free                    | 100 compute hours per project per month, 1 GB, sleeps after 5 minutes |

Three consequences of these limits:

1. **Neon never sleeps under this API.** The background workers poll every 5 to 30 seconds,
   so the compute stays awake all month, about 730 hours at the smallest size. Whether that
   fits in 100 compute hours depends on the compute size Neon bills for; check the usage
   page after the first two days. If it does not fit, raise the poll intervals
   (`INTEGRATION_WORKER_POLL_SECONDS`, `MAINTENANCE_POLL_SECONDS`,
   `LIFECYCLE_WORKER_POLL_SECONDS`, `COLLABORATION_SWEEP_SECONDS`,
   `AUDIT_SEAL_INTERVAL_SECONDS`) so the compute can sleep between passes. That trade has
   not been measured.
2. **Oracle may reclaim an idle machine** (95th percentile CPU under 20% for 7 days, per its
   documentation). A small beta will look idle. Keep the key backups of section 8 current so
   that losing the machine costs an hour, not the data.
3. **All browser traffic reaches the API from Vercel's addresses.** `RATE_LIMIT_MAX` (per
   client address) is therefore shared by every web user, as described in
   [deployment.md, section 7](deployment.md#7-scaling-beyond-one-host). The per user limits
   are the real control. The CLI and SDKs call the API directly and are counted per address.

## 3. Key provider: the local keyring, for now

The API refuses to start with `NODE_ENV=production` and `ENCRYPTION_PROVIDER=openbao`. That
is decision 1 of [design/key-management.md, section 17](design/key-management.md#17-decisions):
OpenBao ships for development and CI until a staging deployment and an independent review
exist. This guide does not change that.

The beta therefore runs `ENCRYPTION_PROVIDER=local` with
`ENCRYPTION_SELF_MANAGED_ACKNOWLEDGED=true`, exactly as [deployment.md](deployment.md)
describes. The path to OpenBao later is the one the design already has: stand up OpenBao as
one more service on this host (its staging option 1), run it against a staging branch, then
move workspaces with `keys:migrate`, which rewraps keys and never touches secret values.

## 4. Accounts to create

Only the operator creates these. None needs a paid plan.

1. Neon: a new **production** branch, or a new project, with Neon Auth enabled on it. Never
   reuse the Develop branch, its users or its keys.
2. Oracle Cloud: one Always Free ARM instance (Ubuntu LTS). Sign up asks for a payment card
   for identity checks; stay on the Always Free tier so nothing is charged.
3. A host name for the API. Without a paid domain, use a free dynamic DNS name that points
   at the instance's public address. Let's Encrypt needs a real name; a bare address will
   not get a certificate.
4. Vercel: a Hobby account, with this repository imported.

## 5. API host setup

On the instance, as an operator with sudo:

1. Install Docker Engine and the Compose plugin from Docker's own repository.
2. Open ports 80 and 443 twice: in the Oracle network security list, and in the instance's
   own firewall. Oracle's Ubuntu images are known to block everything but SSH by default;
   confirm with `curl` from outside once Caddy runs.
3. Clone the repository at the release tag.
4. Build the images (about 10 to 20 minutes on 2 ARM CPUs, not measured):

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
   (mode 0600). Values that differ from the single host deployment:

   | Variable                                              | Value                                                 |
   | ----------------------------------------------------- | ----------------------------------------------------- |
   | `TRUST_PROXY`                                         | `true` (Caddy is the one trusted hop)                 |
   | `CORS_ORIGINS`, `APP_BASE_URL`, `AUTH_TRUSTED_ORIGIN` | The web origin on Vercel, `https://<name>.vercel.app` |
   | `REDIS_URL`                                           | `redis://:<password>@redis:6379`                      |

7. Create the keys with the operator tool in a one off container (key directory mounted
   read write for this step only), then lock the files:

   ```bash
   OPS="docker run --rm --user 10001:10001 --env-file infrastructure/deployment/env/api.env \
     -v /srv/envvault/keys:/run/envvault/keys envvault-api node dist/ops/main.js"
   $OPS keys:init --out /run/envvault/keys/keyring.json
   $OPS integrity:init-key --out /run/envvault/keys/integrity.json
   sudo chmod 0400 /srv/envvault/keys/*.json
   ```

   Then make the recovery key and the first keyring backup as in
   [operational-runbook.md, section 1](operational-runbook.md#1-initial-key-setup), and move
   both off the instance at once (section 8).

## 6. Database, then start

1. Apply migrations with the migrate image, whose environment names the production branch
   and nothing else:
   `docker compose -f infrastructure/deployment/compose.api-host.yml --profile migrate run --rm migrate`.
2. From a trusted machine with the repository, synchronise the built in roles:
   `pnpm db:sync-catalog --database-host <production host>`. Check the host it prints.
3. Start the stack, with the two values Caddy needs:

   ```bash
   API_DOMAIN=<api host name> ACME_EMAIL=<operator email> \
     docker compose -f infrastructure/deployment/compose.api-host.yml up -d
   ```

4. From outside: `curl https://<api host name>/api/v1/health/ready` must answer 200 and
   report the database, the keys and the `redis` rate limit store.

Do not seed. The production branch starts empty.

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

Then, in the Neon console, add `https://<name>.vercel.app` to the trusted domains of Neon
Auth on the production branch. Sign up and password reset fail until this is done.

Turn off Vercel preview deployments for this project, or give previews no environment
variables. A preview build of an unreviewed branch must not hold the production cookie
secret.

## 8. Backups and routine

| What           | How                                                             | When                        |
| -------------- | --------------------------------------------------------------- | --------------------------- |
| Keyring backup | `keyring:backup`, copied off the instance                       | After setup, every rotation |
| Recovery key   | Offline, in a different place from the backups                  | Once                        |
| Integrity key  | Copied off the instance with the keyring backup                 | After setup, every rotation |
| Backup check   | `keyring:verify-backup --against-database`                      | Monthly                     |
| Audit chain    | `audit:verify`, heads recorded outside the database             | Daily                       |
| Database       | Neon's own history on the free plan; check its retention window | Continuous                  |

Losing the instance without a keyring backup and its recovery key means every stored value
is unreadable for good. No copy of either may sit in the repository, in Vercel or in Neon.

## 9. Before announcing

1. Run the staging pass on these same hosts with synthetic data: sign up, create a
   workspace, add and reveal a value, `envvault login` and `envvault run` from a laptop,
   restart the stack and reveal again.
2. Stop Redis and confirm sensitive actions answer `RATE_LIMIT_UNAVAILABLE`; start it and
   confirm recovery. This closes the "not yet verified" note on the Redis store for one
   instance.
3. Restore the keyring backup into a scratch directory and verify it against the database.
4. Add the beta notice of section 1 to the landing page and the README.
5. Decide who answers when the API is down, and where users see its status.

## 10. Not verified

1. The images have not been built on ARM or anywhere else.
2. The operator tool has not been run from the runtime image as in section 5.
3. Nothing has been deployed to Vercel; the project settings follow its documentation for
   monorepos.
4. Neon compute use with the workers running has not been measured.
5. Email: `EMAIL_PROVIDER` only supports `none`, so workspace invitations are not emailed and
   the product says so. Verification and reset emails come from Neon Auth; its sending limits
   on the free plan were not checked.
