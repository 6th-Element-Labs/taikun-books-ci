# Users and logins Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Named users, password login, invitations, and per-user agent tokens on the Plan/Pulse contract.

**Architecture:** Schema v8 tables in SQLite. Engine owns identity. HTTP login/session match Plan and Pulse. `auth.json` hashes migrate into `TBUserToken` so existing host tokens keep working. UI uses username and password.

**Tech Stack:** Node 22, Express, Knex/SQLite, PBKDF2-SHA256 (210000), Tabler.

## Global Constraints

- Spec: `docs/superpowers/specs/2026-09-16-taikun-books-users-logins-design.md`.
- No new npm dependencies.
- Synthetic users in tests. No secrets in git.
- Submitter cannot see the ledger.

---

### Task 1: Identity crypto, schema, operations, HTTP, UI

**Files:**

- Create: `server/identity.ts`, `server/engine/identity.ts`, `server/tests/u1-users.test.ts`
- Modify: `server/contracts.ts`, `server/capabilities.ts`, `server/auth.ts`, `server/engine/migrations.ts`, `server/engine/service.ts`, `server/engine.cjs.d.ts`, `server/application.ts`, `server/main.ts`, `server/mcp.ts`, `scripts/taikun/service-schema-version.json`, `web/index.html`, `web/app.js`, `scripts/taikun/browser-check.mjs`, `scripts/taikun/handoff.mjs`, `docs/BUILD-PLAN.md`, `docs/handoff/2026-09-14-e8-engine-increment.md`

- [x] Failing tests first
- [x] Minimal implementation
- [x] `npm run check`
- [ ] Commit
