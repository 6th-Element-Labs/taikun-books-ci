# Documents and email Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Store mail and file evidence, attach it to records, and poll `books@` on `atlas@` the way Plan polls IMAP.

**Architecture:** One MailboxPort. Schema v7 tables. Files under `{dataDir}/evidence/{sha256}`. The live Node process polls; a second process cannot take the SQLite lock.

**Tech Stack:** Node 22, Express, Knex/SQLite, Tabler, existing Books engine queue.

## Global Constraints

- One US/USD company. No second mailbox seat.
- Alias `books@taikunai.com` → `atlas@taikunai.com`. Filter and folder `Books`.
- HTTP and MCP share operations. Writes need `idempotencyKey`.
- No LLM. No Auto-Add. No ledger post from mail.
- Synthetic mail in tests only. No secrets in git.
- Schema version lives in `scripts/taikun/service-schema-version.json`.
- Keep remaining gap id `documents`.

---

### Task 1: Schema, contract, store, poll, Tabler

**Files:**

- Create: `server/engine/mailbox.ts`, `server/engine/rfc822.ts`, `server/engine/evidence.ts`, `server/tests/d1-documents-email.test.ts`
- Modify: `server/contracts.ts`, `server/engine/migrations.ts`, `scripts/taikun/service-schema-version.json`, `server/engine/service.ts`, `server/engine.cjs.d.ts`, `server/mcp.ts`, `server/application.ts`, `server/main.ts`, `web/index.html`, `web/app.js`, `scripts/taikun/handoff.mjs`, `docs/BUILD-PLAN.md`, `docs/handoff/2026-09-14-e8-engine-increment.md`, `scripts/taikun/browser-check.mjs`, `deploy/taikun-books-inbox.service`, `deploy/taikun-books-inbox.timer`, `deploy/poll-inbox.sh`, `deploy/install-release.sh`

**Interfaces:**

- Consumes: existing `createEngine`, write queue, `TBBankLine.name`, document get
- Produces: `mail.*` and `evidence.*` actions, schema v7, Inbox view

Implement the spec in `docs/superpowers/specs/2026-09-15-taikun-books-documents-email-design.md`. Tests in `server/tests/d1-documents-email.test.ts` must fail first, then pass.

- [x] Spec and this plan written
- [x] Failing tests
- [x] Minimal implementation
- [x] `npm run check`
- [x] Commit
