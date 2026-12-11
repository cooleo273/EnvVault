# Secure secret sharing

Sharing gives one person one value of one secret for a limited time. It is for handing a
credential to a colleague without pasting it into chat. It is not a way to grant access to an
environment: for that use [temporary access](temporary-access.md).

Code: `apps/api/src/collaboration/secret-shares.service.ts`, tables `secret_shares` and
`secret_share_accesses`.

## 1. Two modes

| Mode                  | Who can retrieve                      | Token                       |
| --------------------- | ------------------------------------- | --------------------------- |
| `RECIPIENT` (default) | One named, signed in workspace member | None                        |
| `LINK`                | Whoever holds the link                | `evs_` plus 256 random bits |

A link with `requireAuthentication: true` (the default) only opens for a signed in, active
member of the workspace. A link with `requireAuthentication: false` is an anonymous bearer
credential and is held to stricter rules (section 3).

## 2. What is stored

1. A share is a pointer with limits: workspace, environment, secret, **one immutable version**,
   mode, recipient, expiry and counters. It holds no value and no copy of the ciphertext.
2. For a link, only the SHA-256 digest of the token is stored. The token is returned once, in
   the response that creates the share, and cannot be shown again.
3. Target, version, mode, recipient, limits and expiry are immutable (update trigger). A share
   cannot be widened, extended or pointed elsewhere after creation.
4. The value is decrypted at retrieval, from the version the share points at, and exists only
   in that call and its response.

## 3. Creating

`POST .../environments/{e}/secrets/{s}/shares`

| Field                   | Rule                                                        |
| ----------------------- | ----------------------------------------------------------- |
| `mode`                  | `RECIPIENT` or `LINK`                                       |
| `recipientMembershipId` | Required for `RECIPIENT`. An active member of the workspace |
| `versionId`             | Defaults to the current version                             |
| `expiresInMinutes`      | 5 minutes to 7 days. Required, there is no default          |
| `maxRetrievals`         | 1 to 10. Default 1 (one time)                               |
| `requireAuthentication` | Default true. Always true for `RECIPIENT`                   |
| `confirmAnonymous`      | Must be true for an anonymous link                          |

1. The creator needs **both** `secret:read` and `secret:share` on the environment. `secret:share`
   is a data plane permission, so on a protected environment it needs a direct grant.
2. On a protected environment creating a share needs a recent step up.
3. An anonymous link additionally needs `confirmAnonymous: true`
   (`422 SHARE_CONFIRMATION_REQUIRED`), a recent step up on every environment, lasts at most 24
   hours and opens at most 3 times.
4. Nobody shares with themselves.
5. 20 shares per user per minute (`SECRET_SHARE_RATE_LIMIT`).

The response of a link share contains `token` and `url` (`/share#<token>`). The token rides in
the URL fragment, which browsers do not send to servers, so it stays out of access logs, proxy
logs and the `Referer` header. The retrieval page reads it from the fragment and posts it in a
request body.

## 4. Retrieving

| Route                                             | For                                       |
| ------------------------------------------------- | ----------------------------------------- |
| `GET /api/v1/shares/received`                     | Shares addressed to the caller            |
| `POST /api/v1/shares/{id}/retrieve`               | The named recipient                       |
| `POST /api/v1/share-links/inspect`                | Whether a link is alive, without using it |
| `POST /api/v1/share-links/retrieve`               | An anonymous link                         |
| `POST /api/v1/share-links/retrieve-authenticated` | A link that needs a sign in               |

Every retrieval checks, in this order of effect:

1. The share exists, is not revoked, not expired and has retrievals left.
2. The workspace, project, environment and secret are still active and the version still exists.
3. **The creator still holds `secret:read` and `secret:share`** on the environment. A share
   stops working the moment its creator loses the right to read or share the secret.
4. For `RECIPIENT`: the caller is the named recipient and still an active workspace member.
   For an authenticated link: the caller is an active member of the workspace.
5. The value decrypts. A value that cannot be decrypted does not cost a retrieval.
6. One retrieval is taken with a single conditional `UPDATE`
   (`retrieval_count < max_retrievals`, not revoked, not expired), so two concurrent requests
   cannot both take the last one. The count, the history row and the audit event commit
   together.

**Every refusal answers `404 SHARE_NOT_AVAILABLE`.** Expired, revoked, used up, wrong recipient,
wrong workspace and never existed are indistinguishable, so the route cannot be used to learn
whether a share or a secret exists. `inspect` answers the same way and reports no names: only
whether a sign in is needed, the expiry and the retrievals left.

Retrieval responses are sent with `Cache-Control: no-store`. Rate limits: the public link
routes (`inspect`, `retrieve`) are counted per client address by the strict limit that also
guards invitation tokens (`RATE_LIMIT_SENSITIVE_MAX`). Signed in retrievals are counted per user
(`SECRET_SHARE_RETRIEVE_RATE_LIMIT`, 20 per minute) and per share
(`SECRET_SHARE_RETRIEVE_RESOURCE_RATE_LIMIT`, 10 per minute).

A recipient gets that one value. Retrieving a share grants no permission on the environment
and does not show other versions, other secrets or history.

## 5. Revoking and expiry

`DELETE .../environments/{e}/shares/{id}`. The creator revokes their own shares; someone who
manages access on the environment (`access_policy:manage`) revokes any. Revoking twice is not
an error. Expiry is checked against the server clock at retrieval. The sweep sends
`secret_share.expired` to the creator for shares that ended unused and later removes old rows.

## 6. History

`GET .../environments/{e}/shares` (the creator's own, or all for whoever manages access) and
`GET .../shares/{id}` with the access history: each retrieval, and up to 20 refusals per share
with the reason (`EXPIRED`, `REVOKED`, `EXHAUSTED`, `RECIPIENT_NOT_MEMBER`, `NOT_A_MEMBER`,
`CREATOR_REMOVED`, `CREATOR_ACCESS_REVOKED`, `SOURCE_UNAVAILABLE`). The history shows who and
when. It never shows the value or the token.

Audit: `secret.shared`, `secret.share_retrieved`, `secret.share_revoked`. Notifications:
`secret_share.created` to a named recipient, `secret_share.retrieved` and `secret_share.expired`
to the creator.

## 7. Web

1. **Environment → Shares** (`/workspaces/{w}/projects/{p}/environments/{e}/shares`): create,
   list, history, revoke. A new link is shown once with a copy button.
2. **Shared with me** (`/shares`): shares addressed to the signed in user.
3. **Retrieval page** (`/share`): works signed out and has no navigation into the product. It
   reads the token from the URL fragment and removes it from the address bar, inspects the link
   without using it, asks before it uses up a retrieval, and shows the value once with a copy
   button. The page is not indexed and sends no referrer. Links that need a sign in are opened
   through a same origin route handler that answers with `no-store`.

## 8. Errors

| Code                            | Status | When                                            |
| ------------------------------- | ------ | ----------------------------------------------- |
| `SHARE_NOT_AVAILABLE`           | 404    | Any dead, foreign or unknown share              |
| `SHARE_RECIPIENT_REQUIRED`      | 422    | Recipient missing, not a member, or the creator |
| `SHARE_CONFIRMATION_REQUIRED`   | 422    | Anonymous link without `confirmAnonymous`       |
| `SHARE_AUTHENTICATION_REQUIRED` | 401    | A link that needs a sign in, called without one |

## 9. Limits of the design

1. Whoever retrieves a value can copy it. Sharing controls delivery, not what happens after.
2. An anonymous link is exactly as safe as the channel it travels through. Prefer a named
   recipient.
3. Revoking a share does not rotate the secret. If a value reached the wrong person, rotate it.
