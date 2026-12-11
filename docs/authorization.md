# Authorization

Neon Auth proves **who** the caller is ([authentication.md](authentication.md)). EnvVault
decides **what** they may do. Authorization is enforced only by the API. The web app
evaluates the same rules purely to decide what to show.

## 1. Principles

- **Default deny.** Every API route declares a requirement; undeclared routes return 403. Missing memberships, roles or grants mean no access.
- **Server-side only.** The caller's identity comes from the verified token. Workspace,
  project and environment ids in a URL only select the target.
- **Parent-child validation (no IDOR).** Projects are loaded inside their workspace and
  environments inside their project, in a single query. Anything outside that chain is
  answered with **404**, exactly like a missing resource.
- **Not visible → 404, visible but not allowed → 403, archived → 409.**
- **Workspace roles never reveal secrets.** No workspace role carries `secret:*`,
  `environment:deploy` or `change_request:*`.
- **No implicit production secret access.** Protected environments never inherit
  data-plane permissions; those must be granted explicitly.

## 2. Hierarchy

```
workspace membership (role) ──► project access ──► environment permissions
```

1. **Workspace.** An ACTIVE membership whose role grants the workspace permission. See
   [workspaces.md](workspaces.md).
2. **Project access** exists when the caller has either
   - an explicit **project membership** (a project role), or
   - a **workspace role holding `project:read`**: Owner and Admin administer every
     project.

   Project permissions are the project-scoped permissions of the workspace role
   combined with the permissions of the project role.

3. **Environment permissions** are computed from three parts:
   - Start with the project permissions that apply per environment.
   - If the environment is **protected**, remove the data-plane permissions
     (`secret:read`, `secret:write`, `secret:delete`, `secret:rollback`,
     `environment:deploy`, `change_request:apply`).
   - Add the environment's **ALLOW** grants, then remove its **DENY** grants. DENY
     always wins, and expired grants are ignored.

   Without `environment:read`, the environment is hidden (404 and omitted from lists).

The evaluator is a pure function, `evaluateProjectAccess` and
`evaluateEnvironmentPermissions` in `packages/shared/src/domain/access.ts`. It is
unit-tested and also covered by mutation-checked API integration tests.

## 3. Roles

### Workspace roles (per workspace)

| Permission                                                                                                       | Owner | Admin | Member | Viewer |
| ---------------------------------------------------------------------------------------------------------------- | :---: | :---: | :----: | :----: |
| Workspace read, member read                                                                                      |   ✓   |   ✓   |   ✓    |   ✓    |
| Workspace settings, invitations, member management, audit read                                                   |   ✓   |   ✓   |        |        |
| `project:create`                                                                                                 |   ✓   |   ✓   |   ✓    |        |
| Administer all projects (`project:*`, `project_member:*`, `environment:*` except deploy, `access_policy:manage`) |   ✓   |   ✓   |        |        |
| Archive, delete or transfer the workspace                                                                        |   ✓   |       |        |        |
| Any `secret:*`, `environment:deploy`, `change_request:*`                                                         |   ✗   |   ✗   |   ✗    |   ✗    |

### Project roles (per project membership)

| Permission                                                               | Project Admin | Developer | Viewer | Deployment Operator |
| ------------------------------------------------------------------------ | :-----------: | :-------: | :----: | :-----------------: |
| `project:read`, `project_member:read`, `environment:read`, `secret:list` |       ✓       |     ✓     |   ✓    |          ✓          |
| `project:update`, `project:archive`, `project:delete`                    |       ✓       |           |        |                     |
| `project_member:manage`, `access_policy:manage`                          |       ✓       |           |        |                     |
| `environment:create/update/delete/protect`                               |       ✓       |           |        |                     |
| `secret:read`, `secret:write` (unprotected only)                         |       ✓       |     ✓     |        |                     |
| `secret:delete`, `secret:rollback`, approvals (unprotected only)         |       ✓       |           |        |                     |
| `environment:deploy` (future machine credentials; unprotected only)      |               |           |        |          ✓          |

Creating a project makes the creator its **Project Admin**.

### Environment roles (granted per environment, ALLOW or DENY)

| Role            | Permissions                                                      |
| --------------- | ---------------------------------------------------------------- |
| Metadata viewer | `environment:read`                                               |
| Maintainer      | `environment:read`, `environment:update`                         |
| Deployer        | `environment:read`, `secret:list`, `environment:deploy`          |
| Secret reader   | `environment:read`, `secret:list`, `secret:read`                 |
| Secret writer   | plus `secret:write`, `secret:delete`, `change_request:create`    |
| Approver        | `environment:read`, `secret:list`, `change_request:review`       |
| Change applier  | `environment:read`, `secret:list`, `change_request:apply`        |
| Secret sharer   | `environment:read`, `secret:list`, `secret:read`, `secret:share` |

Examples:

- Developer on **Development** gets Maintainer (ALLOW), giving metadata management.
- Developer on **Production** gets Metadata viewer (DENY). Production is then hidden.
- DevOps gets Maintainer on Development and QA, plus Deployer on Production. That is the
  only way to deploy to a protected environment.

## 4. Separated permissions

| Capability                         | Permission                       |
| ---------------------------------- | -------------------------------- |
| Read environment metadata          | `environment:read`               |
| Edit environment metadata          | `environment:update`             |
| Manage protection                  | `environment:protect`            |
| Manage environment access (grants) | `access_policy:manage`           |
| Read secret values                 | `secret:read`                    |
| Write secret values                | `secret:write`                   |
| Deploy with machine credentials    | `environment:deploy` (future)    |
| Approve protected changes          | `change_request:review` (future) |

## 5. Escalation guards

- Nobody changes their own project role or their own environment grants
  (`CANNOT_CHANGE_OWN_ACCESS`).
- Project members must be ACTIVE members of the same workspace, enforced by a composite
  foreign key. External identities can join only through a workspace invitation.
- Environment grants can target only people who already have access to the project.
- Granting or revoking access on a **protected** environment requires
  `environment:protect`.
- Protected environments: every metadata change needs `environment:protect`. Removing
  protection or deleting the environment also needs a fresh password step-up. Creating
  or duplicating a protected environment needs `environment:protect`.
- Removing someone from a workspace removes their project memberships and environment
  grants (cascade). Removing someone from a project removes their grants in that
  project.

## 6. Secret permissions (Phase 3B and 3C)

Secret routes are guarded by `@RequireEnvironmentPermission('secret:list')`; the data plane
permission of each operation is checked by `SecretAuthorizationService`, which audits every
refusal as `secret.access_denied`. The catalog names are unchanged, plus `secret:export`:

| Operation                               | Permission                      | Inherited into protected environments |
| --------------------------------------- | ------------------------------- | :-----------------------------------: |
| List, read metadata and version history | `secret:list`                   |                  yes                  |
| Reveal a current or historical value    | `secret:read`                   |      no (explicit grant needed)       |
| Create, update, import                  | `secret:write`                  |      no (explicit grant needed)       |
| Delete, restore (single and bulk)       | `secret:delete`                 |      no (explicit grant needed)       |
| Roll back to an earlier version         | `secret:rollback`               |      no (explicit grant needed)       |
| Bulk export (download)                  | `secret:export` + `secret:read` |      no (explicit grant needed)       |

`secret:export` is separate on purpose: reading values one at a time never implies a bulk
download. Phase 3C role changes: Project Admin gains `secret:export`; the Secret writer
environment role gains `secret:rollback`; a new **Secret exporter** environment role holds
`environment:read`, `secret:list`, `secret:read` and `secret:export`. Developers keep read and
write only. Run `pnpm db:sync-catalog` to apply the changes to existing workspaces.

Reading plaintext in a protected environment (reveals, historical reveals, comparisons,
exports and value comparing import previews) additionally needs a recent password step up
(`STEP_UP_REQUIRED` otherwise). Plaintext reads are also rate limited per user and per
variable ([secrets.md, section 10](secrets.md#10-rate-limits)). Workspace roles carry no
`secret:*` permission at all, so an Owner or Admin who is not a project member cannot even list
variables. Bulk requests are refused whole if any id belongs to another environment.

## 7. Environment intelligence permissions (Phase 3D)

Phase 3D reuses the existing catalog; no permission or role was added, so no catalog sync is
needed. Each operation maps to the permission that already governs the same data:

| Operation                                       | Permission                                                                                         |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Compare metadata of two environments            | `secret:list` on both                                                                              |
| Compare values (environments or snapshots)      | `secret:read` on both, step up if protected, `bulk-read` limit                                     |
| Read the effective configuration                | `secret:list` (inherited rows also need `secret:list` on the base)                                 |
| Set or remove the base environment              | `environment:update` (+ `environment:protect` if protected), `secret:list` on the base             |
| Read validation rules, run readiness            | `secret:list`                                                                                      |
| Change validation rules                         | `environment:update` (+ `environment:protect` if protected)                                        |
| Readiness with value inspection                 | `secret:read`, step up if protected, `bulk-read` limit                                             |
| List and read snapshots, drift, restore preview | `secret:list`                                                                                      |
| Take a snapshot                                 | `secret:write`                                                                                     |
| Restore a snapshot                              | `secret:write` + `secret:rollback` (+ `secret:delete` to delete or undelete), step up if protected |

Refusals of data plane permissions are audited as `secret.access_denied`, like every other
secret operation. An environment the caller cannot see answers 404, and a base the caller
cannot read is shown as **Restricted environment** without its name.

## 8. Phase 3E changes

No permission or role was added. What changed is when and how often the existing rules are
applied:

| Area                                     | Rule                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Retention policy (read, change, preview) | `workspace:update`; including protected environments needs a step up                                                            |
| Retention purge                          | `workspace:delete` (Owner), step up, workspace slug typed as confirmation                                                       |
| Long mutations                           | Import commit, bulk changes, rollback and snapshot restore evaluate permissions again inside the write transaction              |
| Refusals                                 | 403 at the request guard is audited as `authz.denied`, once per user, route and minute                                          |
| Rate limits                              | Per user limits on grants, revocations, member and role changes, invitations and step up, counted after authorization           |
| Operator tooling                         | `pnpm ops` runs with database and key file access on the host; it is outside the role model and must be restricted to operators |

Unchanged and verified by tests: workspace roles carry no secret permission, protected
environments never inherit data plane permissions, DENY wins, expired grants are ignored,
removed members lose access on their next request, another tenant's ids answer 404, and
nobody can change their own role or grants.

New permissions belong in `packages/shared/src/domain/permissions.ts`. Classify each as
project, environment or data plane scoped in `access.ts`, then run `pnpm db:sync-catalog` to
update existing workspaces.

## 9. Phase 4A changes (CLI)

One permission was added: **`secret:runtime`**, which lets `envvault run` load decrypted
values of an environment into a child process (`POST …/environments/:id/runtime`).

| Role                            | `secret:runtime` | Notes                                                        |
| ------------------------------- | :--------------: | ------------------------------------------------------------ |
| Project Admin                   |       yes        |                                                              |
| Project Developer               |       yes        | Developers run their apps; they still cannot export          |
| Environment reader              |       yes        |                                                              |
| Environment writer              |       yes        |                                                              |
| Secret exporter                 |        no        | Export and runtime loading are granted separately on purpose |
| Project Viewer, workspace roles |        no        |                                                              |

- `secret:runtime` is data plane scoped: it is never inherited into protected environments,
  so a protected environment needs a direct ALLOW grant that includes it, plus a recent
  step up. DENY, grant expiry and membership removal apply as for every other permission.
- `secret:export` does not imply `secret:runtime`, and `secret:runtime` does not imply
  `secret:export` or `secret:read` (reveal). `envvault pull` uses the existing export route
  and therefore needs `secret:export` and `secret:read`.
- Inherited values are included in a runtime load only when the caller also has
  `secret:runtime` on the base environment; otherwise they are withheld and counted.
- Refusals are audited as `secret.access_denied`, loads as `secret.runtime_loaded` (ids and
  counts only).
- CLI tokens carry the person's identity but are accepted only on routes marked
  `@AllowCliToken()`; nothing that changes roles, grants or membership is reachable with
  one. See [cli-authentication.md](cli-authentication.md#4-what-a-cli-token-may-do).

The permission key is `secret:runtime` rather than `secret:runtime:read` because catalog keys
have exactly one `resource:action` separator (database check constraint). Existing
workspaces need `pnpm db:sync-catalog` for the role changes.

## 10. Phase 4B: machine identities

No new permission keys: `service_identity:read` and `service_identity:manage` existed in the
catalog and are now project scoped and in use. Role changes (run `pnpm db:sync-catalog`):

| Role                                                            | Change                                                                                                                                       |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace Owner, Admin                                          | Gain `service_identity:read` and `service_identity:manage` (administration only: they still cannot grant data plane access they do not hold) |
| Project Admin                                                   | Gains `service_identity:manage` (already had `service_identity:read`)                                                                        |
| New environment role **Runtime loader** (`environment-runtime`) | `environment:read`, `secret:list`, `secret:runtime`                                                                                          |
| New environment role **Variable lister** (`environment-lister`) | `environment:read`, `secret:list`                                                                                                            |

Machine identities are evaluated by `evaluateMachinePermissions`
(`packages/shared/src/domain/access.ts`), not by the project and environment evaluator:

- only ALLOW grants on the environment, minus DENY grants, count; nothing comes from project
  roles, workspace roles or the identity's creator;
- the result is confined to `MACHINE_PERMISSIONS` (`environment:read`, `secret:list`,
  `secret:runtime`) and to the access token's scopes;
- only roles made entirely of machine permissions can be granted to a machine
  (`ROLE_NOT_MACHINE_GRANTABLE`);
- an ALLOW grant (and lifting a DENY) needs `access_policy:manage` on the environment,
  `environment:protect` if it is protected, every permission of the role there yourself
  (`GRANT_EXCEEDS_AUTHORITY`) and a recent step up;
- the database ties each grant to the identity's own project.

Machine tokens are accepted only on `@MachineRoute()` routes and people's tokens are refused
there; see [machine-identities.md](machine-identities.md).

## 11. Phase 5A: GitHub Actions trust bindings

No new permission keys or roles. A trust binding lets a GitHub workflow
authenticate as a machine identity, the same power as issuing it a credential,
so the same rules apply:

| Action                         | Requires                                                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List, view, recent attempts    | `service_identity:read` on the project                                                                                                                                    |
| Create, change, enable, delete | `service_identity:manage`, a recent step up, and the caller's own permissions on every bound environment for what the binding's scopes unlock (`GRANT_EXCEEDS_AUTHORITY`) |
| Disable                        | `service_identity:manage` (narrows access, no step up)                                                                                                                    |

`integration:manage` is not used for bindings: a binding is a machine credential
rather than a sync integration (Phase 5B gives that permission to admin roles for
deployment integrations).

A binding can only name environments the identity already has a grant on, so
it cannot widen what the identity reaches. A binding that reaches a protected
environment must restrict events and branches or a GitHub deployment
environment (`OIDC_PROTECTED_POLICY_REQUIRED`), and the identity still needs a
direct grant there. Machine tokens issued through a binding are evaluated by
`evaluateMachinePermissions` like any other, limited to the binding's
environments; machine tokens cannot call the binding routes
(`MACHINE_TOKEN_NOT_ALLOWED`). See
[integrations/github-oidc.md](integrations/github-oidc.md).

## 12. Phase 5B: deployment integrations

`integration:read` and `integration:manage` (in the catalog since Phase 1) are now
used, and are project permissions: they pass from workspace roles to projects like
`service_identity:*`. Role changes (run `pnpm db:sync-catalog`):

| Role                   | Change                                                      |
| ---------------------- | ----------------------------------------------------------- |
| Workspace Owner, Admin | Gain `integration:read` and `integration:manage`            |
| Project Admin          | Gains `integration:manage` (already had `integration:read`) |

| Action                                                        | Requires                                                                                         |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| View connections, mappings, history                           | `integration:read`                                                                               |
| Preview a synchronisation                                     | `integration:read` and `secret:list` on the environment                                          |
| Connect, replace token, link, add mapping, enable, disconnect | `integration:manage` and a recent step up                                                        |
| Disable, check, remove a mapping                              | `integration:manage`                                                                             |
| Synchronise (copy values to Vercel)                           | `integration:manage`, a recent step up, and `secret:read` and `secret:export` on the environment |

Managing an integration never implies access to values: copying values out is an
export, with the export rules (direct grants on protected environments). Refusals
are audited as `integration.sync_refused`. Protected environments and Vercel
Production also need an explicit confirmation in the request. See
[integrations/vercel.md](integrations/vercel.md).

## 13. Phase 5C: integration automation

No new permissions and no catalog changes. Who can do what:

| Action                                 | Requires                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------- |
| View summary, jobs, attempts, health   | `integration:read`                                                                           |
| Drift report (reconciliation preview)  | `integration:read` and `secret:list` on the environment                                      |
| Queue a job, retry a job               | `integration:manage`, a recent step up, `secret:read` and `secret:export` on the environment |
| Cancel a job, delete a rule            | `integration:manage`                                                                         |
| Create a rule, run it now              | `integration:manage`, a recent step up, and the access a run needs                           |
| Edit a rule, request a policy          | `integration:manage` and a recent step up                                                    |
| View approvals                         | `integration:read`, or `change_request:review` on that approval's environment                |
| Approve                                | `change_request:review` on the environment and a recent step up; not the requester           |
| Deny                                   | `change_request:review` on the environment; not the requester                                |
| Withdraw an approval                   | `integration:manage`                                                                         |
| Read own notifications and preferences | Signed in                                                                                    |

Machine tokens are refused on all of these, like the rest of the integrations API.

Background runs have no session, so they cannot rely on the request guard. A worker reads
the initiator's membership, project role and grants from the database on every attempt and
again before every batch, using the same `evaluateProjectAccess` and
`evaluateEnvironmentPermissions` as the guard. Rules act as their creator, and audit events
for rule runs have a SYSTEM actor with the rule id, while reads of values stay attributed to
the creator. Step up cannot apply to a background run: it is taken when the job is created,
and for rules when the rule is created or edited.

Approval rules are in [integrations/automation.md](integrations/automation.md#3-protected-targets).
Reusing `change_request:review` keeps one reviewer role: Environment Approver grants it on one
environment, and Phase 6 can build on it. Project Admins hold it too, so on a protected
environment another Project Admin can approve; separation comes from the requester check, which
the database enforces as well.

## 14. Phase 6: approvals, temporary access and sharing

### Catalog changes

| Change                                                           | Why                                                                                     |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| New permission `secret:share` (sensitive, data plane)            | Sharing a value is a different act from reading it                                      |
| `secret:share` added to **Project Admin**                        | Admins already read and export; on protected environments it still needs a direct grant |
| New environment role **Change applier** (`environment-releaser`) | Applies approved requests without being able to write, review or read values            |
| New environment role **Secret sharer** (`environment-sharer`)    | Reads and shares on one environment                                                     |

No other built in role changed. Developer, Viewer and Deployment Operator hold neither
`secret:share` nor `change_request:apply`. `catalog.test.ts` pins this. Existing workspaces
receive the new roles and the Project Admin change when `pnpm db:sync-catalog` runs.

`secret:share` and `change_request:apply` join the data plane set: on a protected environment
they are never inherited from a project or workspace role and need a direct environment grant.
`change_request:create` and `change_request:review` stay outside it, as in Phase 5C.

### Who can do what

| Action                                    | Requires                                                                                       |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Open a change request                     | `change_request:create` on the environment                                                     |
| See a request, comment on it              | `environment:read` on its environment (the request is absent otherwise)                        |
| Edit, submit a request                    | Being its requester                                                                            |
| Cancel a request                          | Being its requester, or able to review it                                                      |
| Approve or reject                         | `change_request:review` on the environment; not the requester                                  |
| Decide an access request                  | `access_policy:manage`, plus `environment:protect` when protected; not the requester           |
| Apply                                     | `change_request:apply` on the environment; a recent step up when protected                     |
| Write directly                            | As before, unless the environment is protected and asks for reviewers: then nobody             |
| Grant temporary access                    | `access_policy:manage`, plus `environment:protect` when protected; not to oneself              |
| Ask for temporary access                  | `environment:read`                                                                             |
| Revoke temporary access                   | The holder, or whoever could grant it                                                          |
| Share a value                             | `secret:read` and `secret:share`; step up when protected; step up always for an anonymous link |
| Revoke a share                            | Its creator, or `access_policy:manage` on the environment                                      |
| Retrieve a share                          | Being the named recipient (or holding the link), while the creator still has both permissions  |
| Approval inbox, temporary access overview | Workspace membership; rows are limited to environments the caller can see                      |

### Decisions

1. **Role never replaces review.** The direct write gate has no role exception. The executor
   writes with the authority of the verified approvals, marked by the request id, and the gate
   accepts only that.
2. **Applying is separated from reviewing.** A project admin inherits review on a protected
   environment but not apply, cannot approve their own request, and cannot write directly.
3. **Approvals are rechecked at apply.** Each counted approval must come from someone who can
   still review, so removing a reviewer's access also removes their pending approvals.
4. **Temporary access is a grant.** The evaluation code did not change. DENY wins, expiry is
   read on every request, and protected environments count only direct grants.
5. **A share is not access.** It carries one value and depends on its creator's standing at
   the moment of every retrieval.
6. **Missing and forbidden look the same.** Requests, grants and shares outside the caller's
   view answer `404`; every dead share answers `404 SHARE_NOT_AVAILABLE`.

Machine tokens and CLI tokens are refused on all Phase 6 routes.

## 15. Phase 7: lifecycle, rotation and security alerts

### Catalog changes

| Change                                                              | Why                                                                           |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| New permission `security_alert:manage` (workspace)                  | Acting on an alert is a different act from reading the audit log              |
| `security_alert:manage` added to workspace **Owner** and **Admin**  | They already hold `audit:read` and administer the workspace                   |
| `secret:rotate` added to **Project Admin**                          | Admins already write; on protected environments it still needs a direct grant |
| New environment role **Credential rotator** (`environment-rotator`) | Rotates on one environment without being able to read, write or export values |

No other built in role changed. Developer, Viewer and Deployment Operator hold neither
`secret:rotate` nor `security_alert:manage`, and `catalog.test.ts` pins this. Existing
workspaces receive the changes when `pnpm db:sync-catalog` runs.

`secret:rotate` is in the data plane set: on a protected environment it is never inherited
from a project or workspace role. `rotation_policy:manage` is a project permission and was
already held by Project Admin.

### Who can do what

| Action                                      | Requires                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------ |
| See lifecycle status, policies, rotations   | `secret:list` on the environment                                         |
| Create, change, delete or pause a policy    | `rotation_policy:manage` on the project                                  |
| Turn on automatic rotation                  | The above and `secret:rotate` on the environment                         |
| Request, cancel or retry a managed rotation | `secret:rotate`; step up when protected                                  |
| The same for a manual rotation              | `secret:rotate` and `secret:write`, because the person chooses the value |
| Rotate with deployment targets              | Also `secret:read` and `secret:export`                                   |
| Verify a credential                         | `secret:rotate`; step up when protected and a check exists               |
| Approve a rotation                          | `change_request:review` on the environment; not the requester            |
| Read alerts, summary and detection rules    | `audit:read` on the workspace                                            |
| Acknowledge, resolve, assign, change a rule | `audit:read` and `security_alert:manage`                                 |

### Decisions

1. **Rotating is not reading.** `secret:rotate` returns no value on any route. A person who
   holds only that permission cannot reveal the secret before or after a rotation, and needs
   `secret:write` as well to supply a value of their own choosing.
2. **Background work has no authority of its own.** The worker acts as the requester (or, for
   a schedule, as the person who last edited the policy) with that person's access read again
   at the start of every attempt. Access removed while a rotation waited stops it.
3. **A schedule is not a reviewer.** On a protected environment a scheduled rotation always
   waits for approval, and the worker verifies the approved change request itself instead of
   trusting the rotation's status.
4. **Automatic rotation is opt in and personal.** It is off by default, and turning it on
   takes `secret:rotate`, because rotations will then run in that person's name.
5. **Synchronisation keeps its own rules.** A rotation sends values only to targets listed
   on the policy, in the requester's name, through the Phase 5B and 5C checks.
6. **Alerts follow the audit log.** Whoever may read the workspace audit log may read alerts.
   Changing them is a separate permission. Alerts of another workspace answer `404`.

Machine tokens and CLI tokens are refused on all Phase 7 routes.

## 16. Workspace key permissions

Two workspace permissions cover the key that protects a workspace
([design/key-management.md](design/key-management.md), section 9).

| Permission             | Built in roles   | Allows                                                                              |
| ---------------------- | ---------------- | ----------------------------------------------------------------------------------- |
| `workspace_key:read`   | `owner`, `admin` | Seeing which key provider protects the workspace, its health and migration progress |
| `workspace_key:manage` | `owner`          | Proposing and approving a change of that key, including a customer managed key      |

1. Neither permission reveals a credential, a key or a value.
2. `workspace_key:manage` is marked sensitive and is not given to `admin`: whoever changes
   the key decides who can unwrap every value in the workspace. A custom role can include it
   deliberately.
3. Existing workspaces receive both through `pnpm db:sync-catalog`. That command writes to
   the database, so it prints the database host and refuses any host that is not this
   machine unless `--database-host <host>` matches it exactly.
