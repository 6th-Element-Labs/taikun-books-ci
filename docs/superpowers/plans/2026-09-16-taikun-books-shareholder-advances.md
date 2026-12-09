# Shareholder advances import Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Book every founder-paid company expense, 2023 to 2026-09-11, as one submitted journal entry each, `Dr expense / Cr Shareholder Loan – S. Ridder`, through the public operations, with a re-runnable journal CSV importer.

**Architecture:** Export the workbook sheet to a CSV in Dropbox. A Node importer posts each CSV row as `document.create` + `document.submit` with a content-derived idempotency key. Accounts are added first through `document.create` (`Account`). Evidence attaches after.

**Tech Stack:** Node 22, existing Books engine and HTTP API, Python 3 stdlib for the one-off workbook export.

## Global Constraints

- Spec: `docs/superpowers/specs/2026-09-16-taikun-books-shareholder-advances-design.md`.
- No raw SQL on the live database. Writes as `bookkeeper`.
- Real data stays in Dropbox. Tests are synthetic.
- No new npm dependencies.
- No interest entries.

---

### Task 1: Importer with tests

**Files:**

- Create: `server/journal-import.ts`, `server/tests/l1-journal-import.test.ts`
- Modify: `server/main.ts` (subcommand `import-journal`)

**Interfaces:**

- Exports: `parseJournalCsv(text)`, `journalKeys(rows)`, `importJournalRows({ rows, call, log })`
- CLI: `node dist/server.cjs import-journal --file <csv> --url <base> [--dry-run]`, token in `BOOKS_TOKEN`

- [x] Failing tests: parse and key rules, engine post and replay, pre-fiscal-year date
- [x] Minimal implementation
- [x] `npm run check`
- [x] Commit

### Task 2: Workbook export (outside the repo)

**Files:**

- Create (Dropbox, not git): `Taikun/Finance/Accounting/export-shareholder-advances.py`, `Taikun/Finance/Accounting/shareholder-advances-2023-2026.csv`

- [x] Export with account mapping; one duplicate row (Model Rocket #1373) dropped; 1,456 rows, grand total 531,746.40
- [x] `--dry-run` of the importer on the CSV shows the same totals

### Task 3: Live run

- [x] Create a `bookkeeper` credential for the importer on the host; keep the token in the macOS Keychain
- [x] Add the 6 new accounts through `document.create` (`Account`)
- [x] Post one 2023 row; read it back; confirm the date posted (JV-1001, 2023-03-05)
- [x] Run the importer for the full CSV (JV-1001 to JV-2456, 28 min over HTTPS)
- [x] Ingest the note draft, the workbook, and the CSV as evidence; attach to JV-1001
- [x] Verify: entry count 1,456; trial balance per account exact; balance sheet defect found and fixed (cumulative columns), hosted readback after the next release

### Task 4: Record

**Files:**

- Modify: `docs/BUILD-PLAN.md`, `docs/HOSTING.md`, `scripts/taikun/handoff.mjs`, `docs/handoff/2026-09-14-e8-engine-increment.md`

- [x] Record the import (counts, totals, key scheme, evidence ids) in `docs/HOSTING.md`
- [x] Update build plan status
- [x] `npm run ci:public`, `npm run ci:record`, push, PR #26, merge; released as `6496e38`
