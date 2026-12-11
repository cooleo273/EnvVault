# Design: platform master key in OpenBao and customer managed keys

Status: proposal, revised on 2026-12-09 after the owner's review (decisions in section 17).
Nothing in this document is implemented. No code, cloud resource or database change happens
until the revised document is confirmed.

Related: [encryption.md](../encryption.md), [key-management.md](../key-management.md),
[threat-model.md](../threat-model.md).

## 1. Goals and limits

1. **Part A.** The platform master key leaves the local keyring file and lives in a self
   hosted OpenBao Transit engine. The API asks OpenBao to wrap and unwrap; the master key
   never leaves OpenBao.
2. **Part B.** A workspace can put its data under a key its owner controls. This delivery
   supports a Transit key in the customer's own Vault or OpenBao. When the customer revokes
   access, that workspace's secrets become unreadable.
3. **Zero cost.** No paid cloud resource and no paid license. OpenBao is MPL 2.0.
4. **No value is encrypted again.** Migration rewraps keys only.
5. **Fail closed.** A provider that is down, sealed or revoked makes reveals fail. Nothing
   falls back to the local keyring.

Delivery order: the hierarchy and Part A, then migration, then Part B with Transit only.
Part A ships for development and CI only; staging is deferred.

Not in this delivery: the AWS KMS provider (designed in section 4 so the interface can take
it later, not built, and no AWS account is created), an HSM, a hosted key service run by
EnvVault for others, Google Cloud KMS, Azure Key Vault, and client side encryption.

## 2. How it works today

Read from `packages/crypto` and the two documents above.

| Piece             | Today                                                                                                                                                                                                                                                                                                                |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DEK               | 256 random bits, one per secret version, used for one AES-256-GCM encryption, then zeroed. Stored only wrapped, in `secret_versions.encrypted_data_key`.                                                                                                                                                             |
| KEK               | One per key version in the local keyring file. The same keyring protects every workspace. `LocalKeyProvider` wraps each DEK with AES-256-GCM into a 61 byte blob.                                                                                                                                                    |
| Value AAD         | Domain `envvault/secret-value`, envelope format version, algorithm, and five ids: workspace, project, environment, secret, secret version. No key version, so a rewrap never touches the ciphertext.                                                                                                                 |
| Wrap AAD          | Domain `envvault/data-key-wrap`, provider id, key id, key version, purpose (`secret-value` or `integration-credential`), and the same ids.                                                                                                                                                                           |
| Envelope          | Names exactly one provider id, key id and key version. Decryption uses that key and never searches for another.                                                                                                                                                                                                      |
| Rewrap            | `SecretCipher.rewrapSecret` unwraps with the stored version and wraps under the active one. `rewrapAll` stores each result with a compare and set on the old key version. Only the wrapped key and key reference change; a database trigger forbids anything else. It refuses an envelope from a different provider. |
| `encryption_keys` | One row per workspace and key id: provider, key reference, status. Holds no key material.                                                                                                                                                                                                                            |

What `provider.ts` already abstracts: `KeyManagementProvider` has `generateDataKey`,
`wrapDataKey`, `unwrapDataKey`, `rotateWrappingKey`, `getActiveKeyVersion`,
`listKeyMetadata` and `validateKeyConfiguration`. No operation returns a KEK.
`WrappedDataKey.wrappedKey` is already defined as opaque provider bytes, and the envelope
already records the provider id. Business code depends only on this interface.

What it does not cover yet:

1. A provider is one process wide object. Nothing selects a provider per workspace.
2. Every wrap would be a network call if a remote provider implemented the interface
   directly: one call per reveal and per write.
3. `rewrapSecret` cannot move an envelope from one provider to another.
4. Provider errors have no category for "reachable later" versus "access was taken away".

## 3. Key hierarchy

```
Root key            held by the provider: OpenBao Transit, or the local keyring (dev)
   │ wraps (provider call, bound to the workspace and KEK version)
   ▼
Workspace KEK       256 random bits per workspace and version, stored only wrapped
   │ wraps (local AES-256-GCM, existing wrap AAD)
   ▼
DEK                 unchanged: one per secret version
   │ encrypts (unchanged)
   ▼
Secret value        unchanged
```

1. The provider is called only to wrap or unwrap a workspace KEK. Reveals and writes use the
   KEK from memory.
2. A workspace KEK is generated by `crypto.randomBytes` in the API, wrapped at once by the
   workspace's root provider, and stored in `encryption_keys`. Its plaintext exists only in
   API memory.
3. One provider call changes who controls a whole workspace: wrap the same KEK under another
   root key. That is what makes BYOK and migration cheap.
4. One KEK per workspace gives per tenant cryptographic erasure, which the current design
   lacks: destroy the wrapped KEK rows and that workspace's values are gone, backups aside.

### KEK cache

- In memory only, per API process. Never Redis, never disk, never logged.
- Keyed by KEK id and version. Entries are `DataKey` objects and are zeroed on eviction.
- TTL: 300 seconds by default, configurable from 30 to 900. Bounded size with least recently
  used eviction.
- A failed unwrap is never cached as success. Failures are remembered for 10 seconds so a
  dead provider is not hammered.
- Flushed for a workspace when its key configuration changes or its KEK rotates.
- Consequence to state plainly: after a customer revokes access, each API instance can still
  read that workspace for up to one TTL. The TTL is the revocation delay.

## 4. Provider abstraction

One interface, extended in place. No second abstraction.

1. `KeyManagementProvider` stays the single interface. A new `DataKeyPurpose` value,
   `workspace-kek`, marks a wrap of a workspace KEK.
2. Root providers implement it. Two are built now, the third is designed only:
   - `LocalKeyProvider` (exists). Development and tests only. Refused as a root in
     production once this feature ships; the self managed production mode in
     key-management.md section 7 is retired after migration.
   - `OpenBaoTransitProvider` (new). Platform root, and customer Vault or OpenBao.
   - `AwsKmsProvider` (later). Customer keys only. Not built in this delivery.
3. `WorkspaceKeyProvider` (new) also implements `KeyManagementProvider` and is what
   `SecretCipher` receives. It resolves the workspace from the context, obtains the KEK from
   the cache or by one unwrap at the root provider, and wraps the DEK locally with the
   existing AES-256-GCM wrap format and AAD. `SecretCipher`, `SecretVault` and every caller
   stay as they are.
4. Envelopes written by it carry provider id `kek`, key id = the `encryption_keys` row id,
   key version = the KEK version. Legacy envelopes keep provider id `local`.
5. `rewrapSecret` gains a source provider argument so a DEK can move from `local` to `kek`.
6. New error classes in `errors.ts`, both fail closed:
   - `KeyProviderUnavailableError` (`KEY_PROVIDER_UNAVAILABLE`): timeout, network error,
     sealed, 5xx. Worth retrying later.
   - `KeyAccessDeniedError` (`KEY_ACCESS_DENIED`): the provider answered and refused, or
     the key is disabled or deleted. Retrying does not help.

### OpenBao Transit provider

Checked against the official documentation of OpenBao 2.7.3 (section 16 lists the sources).

| Operation  | Transit call                                                               |
| ---------- | -------------------------------------------------------------------------- |
| wrap KEK   | `POST /transit/encrypt/:name` with `plaintext` and `context`, both base64  |
| unwrap KEK | `POST /transit/decrypt/:name` with `ciphertext` and `context` (base64)     |
| rotate     | `POST /transit/keys/:name/rotate` (operator only, not in the API's policy) |
| self test  | wrap and unwrap a random value with the self test context                  |

- The response to encrypt carries `ciphertext`, for example `vault:v1:<base64>`. OpenBao
  keeps the `vault:` prefix, and the number after `v` is the key version. The provider parses
  that number and stores it as the root key version; anything not matching
  `vault:v<digits>:<base64>` is refused. The response to decrypt carries `plaintext` in
  base64.
- Key type `aes256-gcm96`, which is the documented default, created with `derived=true`,
  `exportable=false` and `allow_plaintext_backup=false`. The documentation states that with
  derivation enabled every encrypt and decrypt request must provide a context, so the
  binding cannot be skipped. `exportable` and `allow_plaintext_backup` cannot be turned off
  once set, so they are never turned on.
- `key_version` is not sent on encrypt: the latest version is used, as documented.
- The `associated_data` parameter is not used. The documentation lists the ciphers it
  applies to with a name that does not exactly match `aes256-gcm96`, and does not say
  whether it combines with derived keys. The derived key context alone carries the binding.
- The API authenticates with AppRole. Its policy allows only `update` on the encrypt and
  decrypt paths of that one key. It cannot read, export, rotate, configure or delete keys.
- The secret id is read from a file mounted read only, never from an inline environment
  value in production. Tokens are short lived and renewed.
- TLS is required outside loopback, verified against a configured CA file.

### AWS KMS provider (designed, not built in this delivery)

Kept here so the interface, the binding and the schema are shaped to take it later. No AWS
account is created and no AWS dependency is added now. These calls were not checked against
AWS documentation; that check belongs to the delivery that builds it.

| Operation  | KMS call                                                              |
| ---------- | --------------------------------------------------------------------- |
| wrap KEK   | `Encrypt` with `KeyId` (full ARN), `EncryptionContext`                |
| unwrap KEK | `Decrypt` with `KeyId` (full ARN, always passed), `EncryptionContext` |
| self test  | `Encrypt` then `Decrypt` of a random value                            |

- Access is cross account: `sts:AssumeRole` into a role in the customer's account, with an
  external id that EnvVault generates per workspace (256 random bits, shown to the customer,
  never chosen by them). That closes the confused deputy hole.
- The role needs only `kms:Encrypt`, `kms:Decrypt` and `kms:DescribeKey` on one key. The
  setup page shows the exact trust policy and key policy to paste, with the encryption
  context as a policy condition.
- Session duration 15 minutes. Session credentials are held in memory only.
- `Decrypt` always passes the key ARN, so a ciphertext cannot be redirected to another key.
- The KEK is 32 bytes, far below the 4096 byte limit of `Encrypt`.
- It needs EnvVault to own an AWS account for its identity. That is free of charge, but the
  owner decided against it for now.

### Customer Vault or OpenBao

Same provider class as the platform root, configured per workspace. Two extra concerns:

1. **Stored credential.** The customer supplies an AppRole role id and secret id (preferred)
   or a token. It is encrypted as an `integration-credential` envelope under the platform
   root, never under the customer's own key, and never returned by any API.
2. **Outbound requests to an address a user typed.** See section 11.
3. **TLS trust is per workspace.** The configuration may include one CA certificate in PEM
   form. It is not secret, it is stored with the configuration, and it is the only trust
   anchor for that workspace's connection. Without one, the public roots apply. The process
   wide `NODE_EXTRA_CA_CERTS` is never the way a customer CA is trusted.

## 5. Binding

The provider side context mirrors the wrap AAD, so a wrapped KEK copied to another
workspace or version fails at the provider.

| Field         | Value                                          |
| ------------- | ---------------------------------------------- |
| `domain`      | `envvault/workspace-kek-wrap` (new AAD domain) |
| `workspaceId` | lowercase UUID                                 |
| `kekId`       | `encryption_keys.id`                           |
| `kekVersion`  | KEK version                                    |
| `purpose`     | `workspace-kek`                                |

- **AWS KMS (when built):** these five pairs are the `EncryptionContext`. They are ids, not secrets,
  which matters because CloudTrail records the context in clear text. The customer can audit
  every unwrap by workspace.
- The names are `kekId` and `kekVersion`, not `keyId` and `keyVersion`: a root provider adds
  its own key id and version to what it authenticates, and a duplicate name is refused.
- **OpenBao:** `context` is the canonical `encodeAad` bytes of the same fields, base64
  encoded. With a derived key, a different context derives a different key and the
  decryption fails.
- **DEK wraps** keep today's wrap AAD, with provider `kek`, the KEK row id and KEK version.
  The value AAD does not change at all.

## 6. Migration

Dual read is by explicit reference, never by trying keys: an envelope names `local` or
`kek`, and only that path is used.

1. **Deploy.** The API loads the root provider and, while legacy envelopes exist, the local
   keyring as a decrypt only source. New writes go to the KEK path at once.
2. **Create KEKs.** For each workspace: generate a KEK, wrap it under the platform root,
   verify by unwrapping and comparing in constant time, store the row.
3. **Rewrap DEKs.** `pnpm ops keys:migrate` walks `secret_versions`, integration
   credentials, change request items and staged rotation envelopes. Each DEK is unwrapped
   with the local keyring, checked against its ciphertext, wrapped under the workspace KEK
   and stored with the existing compare and set. Ciphertext, nonce and tag are untouched,
   and the existing trigger enforces that. The job can be stopped and rerun.
4. **Verify.** `keys:verify` authenticates every envelope through the new path.
   `keys:status` must report zero envelopes on `local`.
5. **Cut over.** Remove the keyring from the API's configuration. From here a `local`
   envelope fails with `KEY_NOT_FOUND`. The keyring and its backup stay offline until the
   oldest database backup that needs them has expired, then are destroyed.

**Rollback before cut over.** The ciphertext never changes, but leaving the new path is
not free: from step 1 every new write is wrapped under a workspace KEK, and step 3 moves
old envelopes there too. Turning the feature off would strand all of them. Rollback is
therefore a reverse rewrap:

1. `pnpm ops keys:migrate --to local` unwraps each DEK with its workspace KEK, checks it
   against its ciphertext, wraps it under the active version of the local keyring and stores
   it with the same compare and set. It covers the same four kinds of envelope as the
   forward run and can be stopped and rerun.
2. It needs the root provider reachable, to unwrap the KEKs, and the local keyring loaded
   with an active version. Both are true until step 5.
3. `keys:status` must report zero envelopes on `kek` before the API is switched back to
   `ENCRYPTION_PROVIDER=local`.
4. It is refused after cut over (the keyring is no longer configured) and refused for a
   workspace on a customer key, which must first return to the platform root.

After step 5 there is no rollback, only restore from backup with the old keyring.

As built:

- `keys:migrate` moves all four kinds of envelope: secret versions, integration
  credentials, proposed values in change requests and replacements staged by rotations.
  One update per envelope changes the wrapped key, the key row and the key version
  together, conditional on the wrapped key that was read.
- The database refused any change to the wrapped key of a proposed value. Migration
  `20261209100000_rewrappable_proposals` replaces that one trigger. The proposed value
  itself (ciphertext, nonce, tag) stays immutable, and the digest reviewers approve covers
  those three and not the wrapped key, so a rewrap leaves every approval bound.
- `keys:status` reports which provider wraps how many envelopes of each kind and exits
  with 3 while both do. `keys:verify` authenticates every envelope of every kind through
  the provider it names.
- Both directions need `ENCRYPTION_PROVIDER=openbao` and
  `ENCRYPTION_LEGACY_KEYRING_FILE`. Without the keyring named, which is the state after
  cut over, the command refuses and changes nothing. It also refuses, before touching
  anything, when the root provider does not pass its check.
- The refusal of `--to local` for a workspace on a customer key arrives with Part B, when
  such workspaces can exist.

Moving a workspace between roots (platform to BYOK, BYOK to platform, one customer key to
another) uses the same pattern one level up:

1. Wrap the current KEK under the new root and store it beside the old wrapping.
2. Verify the new wrapping unwraps to the same bytes.
3. Switch the active wrapping. Keep the old one for a grace period, default 7 days.
4. Create a new KEK version under the new root and rewrap the workspace's DEKs onto it, so
   the old root no longer protects anything current.
5. Delete the old wrapping.

## 7. Failure behaviour

| Situation                               | Reveal                         | Write                    | Everything else                          |
| --------------------------------------- | ------------------------------ | ------------------------ | ---------------------------------------- |
| Provider healthy                        | works                          | works                    | works                                    |
| Provider down or sealed, KEK cached     | works until the TTL ends       | works until the TTL ends | works                                    |
| Provider down or sealed, KEK not cached | `503 KEY_PROVIDER_UNAVAILABLE` | same                     | sign in, metadata, audit, approvals work |
| Access revoked or key disabled          | `503 KEY_ACCESS_DENIED`        | same                     | works                                    |
| Wrapped KEK fails authentication        | `500 SECRET_INTEGRITY_ERROR`   | refused                  | works                                    |

1. Never a fallback to the local keyring, to another workspace's key, or to plaintext.
2. Errors name the category and the workspace only. No provider response body, ARN, address
   or token reaches a client or a log line.
3. Each category raises a Phase 7 security alert through the existing notifications:
   `encryption.provider_unavailable` (HIGH, after 3 failures in 5 minutes) and
   `encryption.key_access_denied` (CRITICAL, on the first one). Workspace owners and holders
   of `workspace_key:manage` receive them.
4. A circuit breaker per provider and workspace stops calls for 10 seconds after repeated
   failures, then probes with one call.
5. Rotation workers, sync jobs and scheduled work that need a value treat both errors as
   retryable and leave their item untouched. A rotation never revokes an old credential
   while its replacement cannot be stored.
6. `/health/ready` reports the platform root as a degraded dependency, not as down: the API
   keeps serving everything that needs no key.

## 8. OpenBao operations

Stated plainly because this is the part the project now owns.

### Unseal

- OpenBao starts sealed after every restart. Until it is unsealed, EnvVault behaves as in
  the "down or sealed" rows above.
- Shamir shares, which is OpenBao's default seal. Development and staging instances use 2
  of 3. A production instance uses 3 of 5, created in a ceremony that is not part of this
  delivery. Shares are held by different people or, for a single operator, in different
  places (password manager, offline paper, hardware token). Unsealing is manual. That is a
  deliberate cost: a stolen disk or host image cannot open itself.
- The dev mode server used in tests starts unsealed and holds everything in memory, so it
  has no shares at all. The share counts apply to any instance that keeps data.
- Auto unseal needs a second trust anchor. A cloud KMS seal is paid and excluded. A transit
  seal needs a second OpenBao, which itself must be unsealed by hand. OpenBao also documents
  a static key seal; a key file beside the data removes the protection and is not proposed.
- Runbook entries to write: unseal after restart, rekey shares when a holder leaves, and
  what to do when shares are lost (restore is impossible; this is total loss).

### Backup

- Storage is integrated Raft on the OpenBao host. Backups are Raft snapshots
  (`bao operator raft snapshot save <file>`, restored with
  `bao operator raft snapshot restore <file>` against the active node), taken on a schedule
  and after every key rotation.
- A snapshot is encrypted by OpenBao's own keyring and is useless without the unseal shares.
  Snapshots and shares are never stored together.
- Snapshots go off the host. A restore drill on a scratch instance is part of acceptance.
- Losing OpenBao and every snapshot means every platform wrapped workspace is unreadable for
  good. The disaster recovery document gains this scenario.
- The Transit key is never exported in clear text.

### Staging at no cost

Decided: deferred. Part A ships for development and CI only, on the dev mode server and the
local keyring. The repository shows no staging host today: `docs/deployment.md` says its
files were never built or run.

For when staging is taken up, the options in the order I would recommend them:

1. **Same host as the staging API**, as one more service in the existing Compose
   deployment, on the backend network with no published port. Weaker isolation, since a host
   compromise reaches both. It still improves on the keyring file: the key is not in the
   API's memory or on its disk, the API's policy cannot export it, and OpenBao keeps its own
   audit log of every unwrap.
2. **A free tier virtual machine** from a provider that offers one without time limit. Free
   tiers change and can be withdrawn; the terms must be checked on the day.
3. **A machine the operator already owns**, reached over a private tunnel. Acceptable for a
   demo, not for anything others rely on.

### While OpenBao is down or sealed

Covered by section 7. In short: reveals and writes continue for at most one cache TTL per
API instance, then fail with a clear error and an alert; nothing else stops; nothing falls
back.

## 9. Authorization and approval

1. New permission `workspace_key:manage`. Granted to the built in workspace `owner` role
   only. Not added to `admin`. Custom roles can include it deliberately.
2. New permission `workspace_key:read` for the status page: provider kind, key reference,
   health, migration progress. Granted to `owner` and `admin`. It exposes no credential.
3. Proposing a change to a workspace's key configuration needs a fresh step up. Enabling a
   customer key, changing it and disabling it (returning to the platform root) are all such
   changes and follow the same rules.
4. Platform operators change the platform root only through `pnpm ops`, never over HTTP.

### A workspace scoped change request

The change goes through Phase 6 change requests, extended with one kind. There is no
separate request table.

- New kind `WORKSPACE_KEY_CHANGE`. Its payload is the proposed configuration without any
  credential; the credential is stored as its own encrypted envelope and referenced.
- `change_requests.project_id` and `environment_id` become nullable, and a check constraint
  ties that to the kind: both are null exactly when the kind is `WORKSPACE_KEY_CHANGE`, and
  both are set for every other kind. PostgreSQL does not check a composite foreign key that
  has a null column, so the row keeps a plain foreign key on `workspace_id`.
- Reused as they are: revision and digest binding of every decision, the transition table
  and its trigger, expiry (7 days), the approvals inbox, comments, the audit trail of the
  request, and Phase 6 notifications.
- **No self approval, for real.** The existing rule stays: the proposer's own decision is
  refused. A reviewer must hold `workspace_key:manage`. Required approvals: 1.
- **Execution.** Provider calls never run inside a database transaction. After approval a
  worker wraps the KEK under the new root and verifies it, then switches the active wrapping
  and moves the request to `APPLIED` in one transaction, the same shape as the snapshot
  restore fix. A run that dies in between leaves the old wrapping active and is retried; the
  second wrapping makes the step repeatable.

### One person workspaces

A workspace where nobody else holds `workspace_key:manage` cannot get a second decision.
The server, never the client, then puts the request in delay mode:

1. `required_approvals` is 0 and a new column `execute_after` is set to 24 hours after
   submission. The request stays `PENDING_REVIEW` and visible in the inbox.
2. Every workspace owner gets a CRITICAL security alert and a notification at once, and
   again one hour before execution.
3. The proposer, or any owner, can cancel during the delay.
4. If someone gains `workspace_key:manage` during the delay, that person can approve early
   or reject. The proposer still cannot approve.
5. When the delay ends, a worker checks again that the digest is unchanged, the proposer
   still holds the permission and the request was not cancelled, records
   `change_request.delay_elapsed` in place of a reviewer decision, and executes.

### The TypeScript contract

The database columns are nullable; the contract for existing kinds is not.

- `changeRequestSchema`, `changeRequestSummarySchema` and the type `ChangeRequest` are
  unchanged: they cover the four kinds about an environment, with `project` and
  `environment` required. `CHANGE_REQUEST_KINDS` still lists those four, so every record
  keyed by kind keeps its type.
- `workspaceChangeRequestSchema` is the new member: `kind` is the literal
  `WORKSPACE_KEY_CHANGE`, and `project` and `environment` are present and `null`.
- `anyChangeRequestSchema` is the discriminated union of the two on `kind`, for code that
  handles both. The inbox item is a discriminated union on `source` in the same way, with
  `workspace_request` as the member that has no project and no environment.
- The SDK types follow from those schemas, so code that handles the existing kinds compiles
  unchanged, and code that narrows on `kind` gets the right shape for the new one.
- The repository maps a stored row into one of the two record types at one place. A row of
  an existing kind with a null project or environment is a fault there, never a value
  passed on. Its existing read methods return only requests about an environment.

### As built

- **Same service, same rules.** `ChangeRequestsService` owns both scopes. The rules of a
  decision that do not depend on what a request is about (waiting for review, not expired,
  not the proposer, the stamped revision and digest, one decision per reviewer) live in one
  function that both scopes call, in one order. Who is eligible differs: an environment
  permission for the four kinds, `workspace_key:manage` for this one, read again inside the
  deciding transaction.
- **The digest** of a workspace request is bound to the workspace id where the others are
  bound to an environment id.
- **One open request per workspace**, enforced under a per workspace advisory lock.
- **Carrying out.** A handler interface (`propose`, `prepare`, `commit`, `discard`) is the
  seam between the request and the code that changes keys. Until Part B registers one, the
  default handler refuses every proposal with `KEY_CHANGE_NOT_AVAILABLE`, so no request can
  be opened. `prepare` talks to providers outside any transaction; `commit` runs in the
  transaction that marks the request `APPLIED`.
- **Delay mode** is chosen by the server at creation when nobody else holds
  `workspace_key:manage`; the request body is strict and cannot ask for it. The collaboration
  worker reminds within the last hour, releases after 24 hours, and carries out approved
  requests. A release reads everything again; a proposer who lost the permission gets the
  request cancelled, recorded as the system.
- **Alerts.** `encryption.key_change_pending` (CRITICAL) is raised from the audit event
  `change_request.delay_started`. All alerts on the workspace key now go to the holders of
  `workspace_key:manage`, no longer to `security_alert:manage`.
- **Routes** as in section 10, under `/workspaces/:workspaceId/change-requests`.
- **Migrations** `20261209110000_workspace_key_change_kind` and
  `20261209110100_workspace_change_requests`. No row changes.

### What this costs in Phase 6 code

Stated so the size is not a surprise:

1. The repository record carries a nullable project and environment, and one mapper turns
   it into the union above. The shared schemas and SDK types for existing kinds do not
   change.
2. Every query that assumes an environment needs a branch for the new kind: list visibility,
   reviewer eligibility, the inbox, the sweeper's rows, notification scope and links.
3. Routes for the new kind live under the workspace (section 10), since the existing ones
   are nested under a project.
4. Existing kinds must behave exactly as before; the Phase 6 suites are the regression test.

## 10. Schema, API, SDK, UI, audit

### Schema

| Change                        | Detail                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `encryption_keys` new columns | `key_version`, `wrapped_key`, `root_provider`, `root_key_ref`, `root_key_version`, `previous_wrapped_key` and its three root columns, `verified_at`. Null for legacy `local` rows. **One row per KEK version:** a workspace key row has provider `kek`, its own id, and `kms_key_ref` equal to that id. An envelope names the row id as its key id and the KEK version as its key version, so the existing key registration finds the row unchanged. A rotation adds a row with a new id and the next `key_version`; the newest row that is not retired is the active one. `key_version` is immutable, unique per workspace, and separate from the older `version` column, which keeps counting every key row of the workspace. |
| `workspace_key_configs` new   | One row per workspace: kind (`PLATFORM`, `VAULT_TRANSIT`; `AWS_KMS` reserved), settings that are not secret (address, mount, key name, namespace, an optional CA certificate in PEM form), a reference to the encrypted credential, status, last check time, last error category.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `change_requests`             | New kind `WORKSPACE_KEY_CHANGE`. `project_id` and `environment_id` nullable, with a check constraint that allows null only for that kind and requires both otherwise. New nullable column `execute_after`. A plain foreign key on `workspace_id` if none exists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Constraints                   | A wrapped key is 1 to 4096 bytes. A `kek` row must have a wrapping. A trigger allows only the wrapping columns and status to change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `change_request_items`        | One trigger replaced so the wrapped key of a proposed value can be rewrapped. No column and no row changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

Check constraints keep a wrapping complete or absent and test each column for NULL by name,
because a CHECK passes on NULL. Two migrations: enum values first, tables and columns second. Neither is applied to Neon
without explicit instruction.

### API routes (under `/workspaces/:workspaceId`)

| Route                                                                     | Permission                                           |
| ------------------------------------------------------------------------- | ---------------------------------------------------- |
| `GET /encryption` status, provider kind, health, migration progress       | `workspace_key:read`                                 |
| `GET /encryption/providers` kinds available in this deployment            | `workspace_key:read`                                 |
| `POST /encryption/check` test a proposed configuration without saving it  | `workspace_key:manage`, step up, rate limited        |
| `POST /change-requests` with kind `WORKSPACE_KEY_CHANGE`                  | `workspace_key:manage`, step up                      |
| `GET /change-requests`, `GET /change-requests/:id` (workspace kinds only) | `workspace_key:read`                                 |
| `POST /change-requests/:id/approve`, `/reject`, `/cancel`                 | `workspace_key:manage`; the proposer may only cancel |
| `POST /encryption/rotate` new KEK version and background rewrap           | `workspace_key:manage`, step up                      |

The change request routes call the existing Phase 6 service; they are a second mount point
for requests that have no project, not a second implementation. No route returns key
material, a wrapped key, a credential or a provider response.

### SDK, CLI, operator tool

- TypeScript SDK: one method per route. Python SDK: status only. CLI: none; these routes
  need a person's session.
- `pnpm ops`: `keys:migrate`, and `keys:status`, `keys:verify`, `keys:rewrap` extended to the
  KEK layer. `keys:rotate` for the platform root points the operator at OpenBao.

### UI

Workspace, Security, a third tab "Encryption": current provider and health, a setup wizard
per kind with the policy text to copy, a connection check, the pending change with its
approval state, migration progress, and a clear banner while the provider is unreachable or
access is denied. It never shows a credential after it is saved.

### Audit events

the existing `change_request.*` events for the request itself, plus
`change_request.delay_started` and `change_request.delay_elapsed`;
`encryption.key_change_applied`, `_failed`;
`encryption.kek_created`, `_rotated`, `_rewrapped`, `_wrapping_removed`;
`encryption.provider_check` (result category only); `encryption.provider_unavailable`;
`encryption.key_access_denied`; `encryption.migration_started`, `_completed`,
`_interrupted`. Metadata holds ids, kinds, counts and error categories. Never ARNs of
other tenants, tokens, addresses with credentials, or provider messages.

## 11. Outbound request safety

A customer supplied Vault address is a server side request to a place a user chose.

1. `https` only. No redirects are followed.
2. The host is resolved once, every resolved address is checked, and the connection is made
   to the checked address. Loopback, private, link local, unique local and metadata ranges
   are refused, for IPv4 and IPv6.
3. Only the Transit encrypt and decrypt paths are ever requested. The mount and key name
   are validated against a strict pattern.
4. Timeouts of 5 seconds, a response size limit, and a rate limit per workspace.
5. A deployment can restrict addresses to an allowlist, and can disable this provider kind.
6. Responses are parsed for the expected fields only. Nothing from them is logged or shown.

When the AWS provider is built, its endpoints are derived from a validated region name,
never from user text.

### Part B as built

- **Enabled by** `BYOK_VAULT_ENABLED=true`, which needs `ENCRYPTION_PROVIDER=openbao`. Off by
  default; with it off every proposal for a customer key is refused.
- **Outbound.** Every request to a customer's instance goes through one client: https only,
  the name resolved once, every address required to be public unless the operator listed
  the exact hostname in `BYOK_VAULT_ALLOWED_HOSTS`, the connection made to the checked
  address, no redirect, bounded answers. Sign in goes through the same client.
- **Trust.** A workspace's CA certificate is stored with its settings and is the only trust
  anchor of its connection. It is checked to be a CA certificate when it is given. A CA
  given for one workspace does not open another server.
- **Credential.** AppRole ids or a token. The role id is sealed together with the secret id,
  so the stored settings and every answer carry neither. Sealed by `ProviderCredentialCipher` directly under
  the platform root with its own purpose, never under the workspace key, since that key is
  wrapped by the customer's provider. Stored in `workspace_key_credentials`, immutable, and
  deleted when its request is rejected, cancelled, expires or fails, or when the workspace
  leaves that provider.
- **Provider id.** What a customer's Transit key wraps is stored as `vault_transit`; the
  platform's as `openbao`. A wrapping of one is never presented to the other.
- **Check before save.** A proposal is tried with a wrap and an unwrap. A provider that
  cannot be used is refused with `KEY_PROVIDER_CHECK_FAILED` and a category; nothing is
  stored.
- **The move**, as in section 6: every version of the workspace key is wrapped under the new
  provider and verified outside any transaction; one transaction then stores the new
  wrappings beside the old ones, the configuration, and the request as applied. After that
  a new key version is created under the new provider, data keys are rewrapped onto it in
  batches by the collaboration worker, and after 7 days with nothing left on an old version
  the old wrappings are removed.
- **Back to the platform key** is the same change with provider `PLATFORM`, offered only to
  a workspace that is on a customer key.
- **Operator rollback.** `keys:migrate --to local` refuses while any workspace is on a
  customer key.
- **Routes.** `GET /encryption`, `GET /encryption/providers`, `POST /encryption/check`,
  `POST /encryption/rotate`. `GET /aws/setup` is not built; AWS is not part of this delivery.
- **Status.** `workspace_key_configs.status` follows the last use of the provider. A wrap or
  unwrap that fails as unavailable sets `UNREACHABLE`, one that is refused sets `DENIED`, and
  the next one that succeeds sets `ACTIVE`. It is written only when it changes. A workspace
  on the platform key has no row to report in, so `GET /encryption` asks the platform root
  with the same probe readiness uses (kept for 15 seconds).
- **What `GET /encryption` returns of the settings:** address, mount, key name, namespace,
  AppRole mount, sign in method, and whether a CA certificate is set.
- **The Encryption tab** (Workspace, Security, shown with `workspace_key:read`): provider and
  health, readable settings, key version, migration progress, the open request with approve,
  reject and cancel, rotation, and a three step setup for a customer key: the command and
  policy to copy, the connection with a check that saves nothing, and the reason. A banner
  shows while the status is `UNREACHABLE` or `DENIED` and says that there is no fallback.
  The credential is held in the open dialog only and no later screen shows it. On a
  deployment without workspace keys the tab says so and offers no change.
- **`GET /drift`** was added for the overview: stored drift results of the mappings the caller
  can see, as names and counts. It is unrelated to keys and listed here only because this
  section lists the routes added in this milestone.

## 12. Configuration

```
ENCRYPTION_PROVIDER=none | local | openbao
OPENBAO_ADDR, OPENBAO_NAMESPACE
OPENBAO_TRANSIT_MOUNT=transit, OPENBAO_TRANSIT_KEY
OPENBAO_APPROLE_MOUNT=approle, OPENBAO_ROLE_ID, OPENBAO_SECRET_ID_FILE
ENCRYPTION_KEK_CACHE_TTL_SECONDS=300        # 30 to 900
ENCRYPTION_LEGACY_KEYRING_FILE              # decrypt only, during migration
BYOK_VAULT_ENABLED=false                    # Part B, not built yet
BYOK_VAULT_ALLOWED_HOSTS                    # Part B, not built yet
```

As built for Part A:

- With `ENCRYPTION_PROVIDER` unset or `local`, nothing changes: the same provider object, the
  same envelopes, no workspace key rows. A test proves it.
- `openbao` is refused when `NODE_ENV` is `production`, matching the decision that Part A is
  for development and CI until a staging deployment and an independent review exist.
- A setting that belongs to another provider is an error, never ignored.
- There is no `OPENBAO_CA_FILE`. A private CA for the **platform** OpenBao is given to Node
  with `NODE_EXTRA_CA_CERTS`. That is the process wide trust store and is for the platform
  instance only. `http` is accepted only on loopback.
- A customer's Vault or OpenBao (Part B) never relies on the process wide trust store. Each
  workspace configuration carries its own CA certificate, and the connection to that
  customer trusts that certificate alone. A CA added for one customer is therefore not
  trusted for another customer, for the platform instance, or for any other outbound call.
- The secret id file is read at every sign in, so a rotated secret id needs no restart.
- **Start.** A provider that is down, sealed or refusing at start does not stop the API. It
  starts, logs the category, and reads fail closed until the provider answers. Any other
  configuration fault stops the start, as a broken keyring does today.
- **Sign in limits.** A request repeats a refused call at most once, and only after a new
  sign in. A token refused within 30 seconds of being issued is not replaced, because a new
  one would be refused the same way. A failed sign in is not repeated until a wait has
  passed; the wait starts at 5 seconds and doubles to 5 minutes. A rejected AppRole
  credential is `KEY_ACCESS_DENIED`, not an outage.
- **Readiness.** `/health/ready` asks the provider to wrap and unwrap a probe, at most once
  every 15 seconds, and reports `encryption: down` while it cannot. The instance stays ready,
  because sign in, metadata and audit need no key. A broken local keyring still fails
  readiness, as before.
- **Alerts.** Each failed read or write records `encryption.provider_unavailable` or
  `encryption.key_access_denied` in the audit trail. The lifecycle worker counts them per
  workspace over 5 minutes and raises an EVENT alert: HIGH after 3 unavailable, CRITICAL on
  the first refusal. They are facts, not tunable detection rules. Until
  `workspace_key:manage` exists they go to the holders of `security_alert:manage`.
- Not covered yet: integration credentials fail closed under the same errors but do not
  record these two audit actions.

## 13. Tests

| Layer                         | How                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AWS KMS provider              | Not in this delivery. When it is built: `aws-sdk-client-mock` over the KMS and STS clients. No LocalStack.                                                                                                                                                                                                                                                                                              |
| OpenBao provider, unit        | A stub HTTP server: request shape, context, error mapping for sealed (503), denied (403) and timeouts.                                                                                                                                                                                                                                                                                                  |
| OpenBao provider, integration | A real `bao server -dev` started from its binary on loopback, in memory, with a throwaway root token. Covers wrap, unwrap, wrong context, rotation, a policy that cannot export, and seal then unseal. Opt in through `INTEGRATION_TEST_OPENBAO_BIN`; CI downloads a pinned release and checks its checksum. No Docker, no LocalStack.                                                                  |
| Hierarchy                     | Property tests: a DEK wrapped for one workspace or version never unwraps for another; cache expiry; cache flush on change; zeroing.                                                                                                                                                                                                                                                                     |
| Migration                     | Local to KEK rewrap leaves ciphertext, nonce and tag byte identical; interrupted runs resume; compare and set under concurrency. Reverse rewrap (`--to local`): after a forward run plus new writes, every envelope returns to `local`, values still decrypt with the keyring alone, ciphertext is byte identical, and the command is refused after cut over and for a workspace on a customer key.     |
| Fail closed                   | Provider down, sealed, revoked: reveals and writes fail with the right code, an alert is raised once, and no path reads the local keyring.                                                                                                                                                                                                                                                              |
| Approval                      | Existing Phase 6 suites unchanged for the other kinds. New kind: proposer cannot approve; digest binding; expiry; step up; the check constraint refuses a null project on other kinds and a set project on this one. Delay mode: chosen by the server, alerts every owner, cancellable, executes only after 24 hours, a new holder can approve early, and a changed digest or lost permission stops it. |
| Outbound safety               | Private and metadata addresses, redirects and DNS answers that change between check and connect are refused.                                                                                                                                                                                                                                                                                            |
| Stored data                   | The existing scan that no table holds a value extends to keys, tokens and wrapped KEK plaintext.                                                                                                                                                                                                                                                                                                        |

All synthetic. No AWS account, and no live customer Vault in automated tests.

## 14. Threat model

| Threat                                                     | Result with this design                                                                                                                                                                                     |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database or database backup stolen                         | Values, DEKs and KEKs are all wrapped. Useless without the root provider.                                                                                                                                   |
| API host disk stolen                                       | No key file to find after cut over. The AppRole secret id is on disk and must be rotated; it can only wrap and unwrap while OpenBao is reachable and unsealed.                                              |
| API process compromised while running                      | The attacker can read any value the API can, and cached KEKs for up to one TTL. Neither part changes that. What changes: the root key cannot be taken away, and access ends when the credential is revoked. |
| OpenBao host compromised while unsealed                    | Platform wrapped workspaces are exposed. BYOK workspaces are not.                                                                                                                                           |
| Platform operator curious about a BYOK workspace           | Cannot unwrap the KEK without the customer's provider, and each unwrap is in the customer's own audit log. An operator who can alter the running API can still read values as they pass through it.         |
| Wrapped KEK moved to another workspace                     | Fails at the provider: the context differs.                                                                                                                                                                 |
| Confused deputy against a customer's AWS role (when built) | Blocked by the external id EnvVault generates per workspace.                                                                                                                                                |
| A user points BYOK at an internal address                  | Blocked by section 11.                                                                                                                                                                                      |
| Customer revokes access                                    | Unreadable after at most one cache TTL per API instance.                                                                                                                                                    |
| Old backups after moving to BYOK                           | Still open to the previous root until they expire. BYOK protects from the rewrap onward.                                                                                                                    |

## 15. Out of scope and remaining risks

1. **Self hosted OpenBao needs an independent security review** before real secrets depend
   on it: its host, its network exposure, its policies, its unseal ceremony and its backups.
   This design does not replace that review.
2. No HSM. OpenBao keeps its keys in software.
3. One OpenBao node. No high availability; a restart stops key access until someone unseals.
4. Values are still plaintext in API memory while a request runs.
5. The audit integrity key (`INTEGRITY_KEY_FILE`) stays a file. Moving it is separate work.
6. Secret sharing links and CLI credentials keep their own mechanisms.
7. **Delay mode does not protect against a taken over sole owner account.** Its alerts and
   reminders are delivered inside the application only. Someone who controls the only
   account that holds `workspace_key:manage` receives them and nobody else does, so the 24
   hours buy nothing in that case. They protect against a mistake, and against an attacker
   only where a second person can still see the workspace. Follow up, not built: an out of
   band channel (email or a webhook) for CRITICAL alerts on the workspace key.
8. Not verified, because they are not used or not built yet: the Transit rewrap and data key
   endpoints, every AWS KMS detail in section 4, and the terms of any free tier.

## 16. Verified facts and sources

Read on 2026-12-09 from official OpenBao sources. Pinned release: **OpenBao 2.7.3**,
published 2026-11-19, the latest stable release on that day.

| Fact                                                                                                                                                                                                                                                    | Source                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Latest stable release is v2.7.3                                                                                                                                                                                                                         | https://github.com/openbao/openbao/releases/tag/v2.7.3                                          |
| Encrypt is `POST /transit/encrypt/:name`; `plaintext`, `context`, `associated_data` and `nonce` are base64; `context` "is required if key derivation is enabled for this key"; `key_version` defaults to the latest; the response field is `ciphertext` | https://openbao.org/docs/api/secret/transit/                                                    |
| Decrypt is `POST /transit/decrypt/:name` with `ciphertext` and `context`; the response field is `plaintext` in base64                                                                                                                                   | same page                                                                                       |
| Create key is `POST /transit/keys/:name`; `type` defaults to `aes256-gcm96`; with `derived`, "all encrypt/decrypt requests to this named key must provide a context"; `exportable` and `allow_plaintext_backup` cannot be disabled once set             | same page                                                                                       |
| Rotate is `POST /transit/keys/:name/rotate`                                                                                                                                                                                                             | same page                                                                                       |
| "The returned ciphertext starts with `vault:v1:`"; the `v1` is the key version, and a rotated key yields `vault:v2:`                                                                                                                                    | https://openbao.org/docs/secrets/transit/                                                       |
| The default seal is Shamir. A static key seal exists and is built in                                                                                                                                                                                    | https://openbao.org/docs/concepts/seal/ and https://openbao.org/docs/configuration/seal/static/ |
| `bao operator raft snapshot save <file>` and `restore <file>`; restore must run against the active node                                                                                                                                                 | https://openbao.org/docs/commands/operator/raft/                                                |
| `bao server -dev -dev-root-token-id="root"`, with `-dev-listen-address` defaulting to `127.0.0.1:8200`; dev mode "runs in-memory and starts unsealed" and must not run in production                                                                    | https://openbao.org/docs/commands/server/                                                       |
| License: Mozilla Public License 2.0                                                                                                                                                                                                                     | https://github.com/openbao/openbao/blob/main/LICENSE                                            |

What the documentation does not say, and how the design handles it:

1. **No limit on the size or format of `context` is documented.** Our context is the
   canonical AAD bytes of five short fields, under 300 bytes. The integration test against
   the real binary proves it is accepted, and a wrong context is refused, before anything
   else is built on it.
2. **`associated_data`** is listed for a cipher named `aes256-gcm`, not `aes256-gcm96`, and
   nothing says whether it combines with derived keys. The design does not use it.
3. The release that introduced the static key seal is not stated. The design does not use
   that seal.
4. The Transit page was read up to its rotate section; the rewrap and data key sections
   were not read and are not used.

## 17. Decisions

Made by the owner on 2026-12-09.

1. **Staging:** deferred. Part A ships for development and CI only.
2. **AWS:** no AWS account for now. Transit BYOK only. `AwsKmsProvider` is out of this
   delivery; the interface, binding and schema stay able to take it.
3. **One person workspaces:** allowed with step up and a 24 hour delay, alerting all owners,
   cancellable during the delay. The same rule applies to disabling BYOK.
4. **Cache TTL:** 300 seconds.
5. **Order:** hierarchy and Part A, then migration, then Part B with Transit only.
6. **Unseal shares:** 2 of 3 for development and staging. 3 of 5 is reserved for a
   production ceremony.
7. **Approval:** through Phase 6 change requests with a workspace scoped kind, not a
   separate table. The schemas and SDK types are a discriminated union on `kind`, so the
   contract of existing kinds does not change.
8. **Rollback:** a reverse rewrap, `keys:migrate --to local`, usable until cut over, with a
   test.
9. **End to end tests** stay on `next dev` with one worker; this feature adds no production
   build of the web app to the test setup.
