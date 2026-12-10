# Taikun Books — users and logins (U)

**Date:** 2026-09-16
**Status:** Approved for implementation (scope 2026-09-16, owner: do U)
**Depends on:** engine service (E8), documents and email (D1)

Taikun Books is an agentic QuickBooks. This increment replaces the shared access-key login with named users, passwords, invitations, and per-user agent tokens. The contract matches Plan and Pulse so a later shared Taikun identity service can sit in front.

## 1. Locked facts

- Same HTTP paths as Plan and Pulse: `/api/login`, `/api/logout`, `/api/session`, `/api/me/password`, `/api/invitations/accept`.
- Roles: `admin`, `bookkeeper`, `reader`, plus `submitter`.
- A submitter can log in, change their own password, and mint tokens at `submitter` only. They cannot call ledger, report, bank, mail, evidence, period, or audit operations. Receipts come in R.
- Passwords: `pbkdf2_sha256$210000$<b64 salt>$<b64 digest>`, same as Plan.
- Session: HttpOnly `books_session` cookie, 12-hour TTL, CSRF token on every cookie write. Bearer agent tokens skip CSRF.
- Failed password logins: 10 tries per username and per client address per minute.
- Schema v8: `TBUser`, `TBInvitation`, `TBUserToken`.
- Existing `auth.json` principals migrate into those tables on engine open. Bearer hashes stay valid as `TBUserToken` rows owned by `owner`. The UI no longer asks for an access key.
- Invitations: admin creates a one-time token (7 days). The accept URL is returned to the admin. Outbound SMTP is not in this increment; the admin sends the link. Expired or used tokens fail closed.
- First owner password: empty after migrate. Set with `user.resetPassword` (admin, including the migrated owner token) or `node dist/server.cjs user set-password <username>`.
- No SSO, no 2FA, no shared identity service.

## 2. Store

**TBUser**

| Column | Role |
| --- | --- |
| `id` | PK. Username, `[a-zA-Z0-9._-]{1,80}` |
| `email` | unique when not empty |
| `displayName` | string |
| `role` | admin / bookkeeper / reader / submitter |
| `passwordHash` | Plan format, empty until set |
| `disabled` | 0/1 |
| `created` | ISO |

**TBInvitation**

| Column | Role |
| --- | --- |
| `id` | PK uuid |
| `email` | string |
| `username` | string |
| `role` | same enum |
| `tokenHash` | sha256 of the one-time token |
| `expires` | ISO |
| `acceptedAt` | ISO or empty |
| `invitedBy` | user id |
| `created` | ISO |

**TBUserToken**

| Column | Role |
| --- | --- |
| `id` | PK uuid |
| `userId` | TBUser.id |
| `label` | string |
| `tokenHash` | sha256 of the bearer |
| `role` | at or below the user's role |
| `kind` | human / agent |
| `created` | ISO |
| `revoked` | ISO or empty |

Migrated `auth.json` rows become tokens with label `migrated:<principal id>` on user `owner` (created if missing, role admin). Principal ids `system:inbox` and `agent:bookkeeper` stay as token labels so existing host tokens keep working.

## 3. Operations

| Action | Who | Write |
| --- | --- | --- |
| `user.list` | admin | no |
| `user.get` | admin | no |
| `user.invite` | admin | yes |
| `user.update` | admin | yes |
| `user.disable` | admin | yes |
| `user.resetPassword` | admin | yes |
| `me.get` | any signed-in user | no |
| `me.changePassword` | any signed-in user | yes |
| `me.tokens.list` | any signed-in user | no |
| `me.tokens.create` | any signed-in user | yes |
| `me.tokens.revoke` | any signed-in user | yes |

`user.update` may change `email`, `displayName`, `role` (not to a role above the actor). `user.disable` refuses to disable the last admin. `me.tokens.create` role defaults to the user's role and cannot exceed it. `user.invite` role cannot exceed the actor's role.

Submitter allowed actions: `me.*` plus `company.status` (so the shell can boot). Everything else is 403.

## 4. HTTP

- `POST /api/login` `{ username, password }` → cookie + `{ user, csrf }`. Origin required.
- `POST /api/logout` → clear cookie.
- `GET /api/session` → `{ user, csrf }` from cookie or 401.
- `POST /api/me/password` `{ currentPassword, newPassword }` + CSRF (also available as `me.changePassword`).
- `POST /api/invitations/accept` `{ token, password, displayName? }` → cookie + user. Public, rate limited.
- `POST /api/v1/session` with `{ token }` stays for one release so existing browser tests and a break-glass key still work. The UI does not show it.

Cookie writes to `/api/v1/operations/*` require `X-CSRF-Token`. Bearer does not.

## 5. UI

- Login: username + password. Plan/Pulse copy.
- Submitter: nav is Receipts only (empty state until R) and Sign out. No ledger, bank, reports, inbox, settings.
- Admin Settings → Users: list, invite (shows accept URL once), change role, disable, reset password, list and revoke that user's tokens.
- Any user: Settings → My account: change password, list/create/revoke own tokens.

## 6. Tests

`server/tests/u1-users.test.ts`, synthetic users only:

- Password login and session; bad password; rate limit.
- CSRF required on cookie writes; bearer writes skip CSRF.
- Submitter 403 on document, report, bank, mail, evidence.
- Invite → accept → login as submitter; expired and reused tokens fail.
- Disable stops cookie and bearer within one request.
- Migrated `auth.json` owner token still authenticates as admin.
- Token mint at own role; cannot mint above own role.
- Last admin cannot be disabled.

## 7. Acceptance on the host

Owner sets a password, logs in with username and password, and is admin. A second person is invited, sets a password, logs in as submitter, sees only Receipts, and gets 403 on ledger operations over HTTP and MCP. Disable stops that user. Migrated inbox and bookkeeper tokens still work.
