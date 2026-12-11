# Temporary access

Access to one environment that ends by itself.

Code: `apps/api/src/collaboration/temporary-access.service.ts`, table `temporary_access_grants`.

## 1. Model

Temporary access is not a second authorization system. The access is an ordinary environment
grant (`access_policies`, the table behind **Environment → Access**) with `expiresAt` set, and
it is evaluated by the same policy as every other grant:

1. A DENY on the same environment still wins.
2. An expired grant is ignored on the next request, whether or not any background job has run.
   Expiry is enforced by the server clock at evaluation time.
3. On a protected environment only direct grants count for data plane permissions, and a
   temporary grant is a direct grant.

`temporary_access_grants` adds what a plain grant lacks: a mandatory expiry, a reason, who
granted it, the request that led to it, and a history row that survives after the grant is gone.
A trigger refuses a history row that does not point at an expiring ALLOW grant of the same
member and environment ending no later than the row says.

## 2. Granting

`POST .../environments/{e}/temporary-access`

| Field                   | Rule                                                   |
| ----------------------- | ------------------------------------------------------ |
| `workspaceMembershipId` | An active workspace member who is part of the project  |
| `roleKey`               | One environment role, shown with its exact permissions |
| `durationMinutes`       | 15 minutes up to the configured maximum                |
| `reason`                | Required, at most 1000 characters                      |

1. The caller needs `access_policy:manage`, plus `environment:protect` on a protected
   environment (`PROTECTION_REQUIRED` otherwise). These are the rules of a permanent grant.
2. Nobody grants access to themselves (`CANNOT_CHANGE_OWN_ACCESS`).
3. The maximum is `TEMPORARY_ACCESS_MAX_HOURS` (default 72). The hard ceiling is 720 hours; a
   deployment can only lower it. Longer answers `422 TEMPORARY_ACCESS_TOO_LONG`.
4. A person who already holds that role on that environment is refused
   (`409 TEMPORARY_ACCESS_EXISTS`), so a temporary grant never shortens or shadows a permanent one.
5. A grant is one role. There is no way to add single permissions, so the least privileged
   role that fits is the minimum.

`GET .../temporary-access/options` lists the roles (with permissions) and the people the caller
may choose, and the maximum duration.

## 3. Requesting

`POST .../environments/{e}/temporary-access/requests` asks for access for oneself. It creates a
change request of kind `ACCESS_GRANT` and grants nothing.

1. The requester needs `environment:read` on the environment.
2. One approval by someone who could have granted the access directly. The requester cannot
   approve it.
3. The grant is created inside the approving transaction, and its clock starts at approval.
4. If the access can no longer be granted at that moment (the person left, already holds the
   role, the role is gone), the request closes as `FAILED` with the reason.

## 4. Revoking

`DELETE .../environments/{e}/temporary-access/{grantId}`

Anyone can give up their own temporary access. Taking someone else's needs the permissions of
granting. Revoking removes the underlying grant in the same transaction, so access stops with
the response. Revoking something already ended answers `409 TEMPORARY_ACCESS_NOT_ACTIVE`.

## 5. Listing and history

`GET /api/v1/workspaces/{w}/temporary-access?status=&environmentId=` and the page
**Workspace → Temporary access**. A caller sees their own grants, and all grants on
environments where they manage access. Status is `ACTIVE`, `EXPIRED` or `REVOKED`; a grant past
its expiry is shown as expired even before the sweep closes its row.

## 6. Sweep

Housekeeping, not enforcement. Every `COLLABORATION_SWEEP_SECONDS` it removes grants that
already stopped counting, closes their history rows, and notifies. One hour before the end it
sends `temporary_access.expiring` (skipped for grants shorter than the notice period).

## 7. Audit and notifications

Audit: `temporary_access.granted`, `temporary_access.revoked`, `temporary_access.expired`, each
with the role key, permissions, expiry and the request id when there was one.

Notifications: `temporary_access.granted`, `.expiring`, `.revoked`, `.expired` to the holder.
