# Taikun Books Year-End Close Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Post income and expense into Retained Earnings for the configured fiscal year, then lock that date, without calling the Balance Sheet a GAAP year-end statement until this package is in.

**Architecture:** Add one admin write `period.year_end`. In the existing company write transaction, submit one `JournalEntry` dated `yearEnd` that zeros Income and Expense leaves and posts the net to `Retained Earnings`. Mark that journal in `TBYearEnd`. Profit and Loss excludes those journals. Trial Balance, Balance Sheet, and General Ledger include them. Cancel of that journal clears the `TBYearEnd` row in the same transaction.

**Tech Stack:** Node 22, TypeScript, Express, MCP, Knex/better-sqlite3, Frappe Books JournalEntry, `npm run check`.

## Global Constraints

- Product bar: agentic QuickBooks. As good as QuickBooks Online at year-end close for one US/USD company, then HTTP/MCP.
- Spec: `docs/specs/2026-09-15-us-chart-and-year-end-close.md` §4.
- Company facts: first close date is `2026-12-31`.
- One `taikun.sqlite`, Express, MCP `books_` + dots to underscores, Tabler thin client.
- `period.close` stays a date lock only. Do not replace it.
- `yearEnd` must equal `AccountingSettings.fiscalYearEnd` as `YYYY-MM-DD`.
- Writes need `idempotencyKey` (`^[a-zA-Z0-9_.:-]{8,128}$`). Reason 3–500.
- Admin only. Bookkeeper and reader are refused.
- Money never passes through a JavaScript `Number`. Use `cents` / `fromCents`.
- `SERVICE_SCHEMA_VERSION` lives only in `scripts/taikun/service-schema-version.json`. YE1 sets it to `6`.
- Inherited tests stay 13 files / 489 assertions.
- Synthetic isolated databases only. No deploy.
- Work in `/Users/steveridder/Library/CloudStorage/Dropbox/Git/taikun-books` on `feat/ye1-year-end`.

## File map

| File | Responsibility |
| --- | --- |
| `scripts/taikun/service-schema-version.json` | `{ "version": 6 }` |
| `server/engine/migrations.ts` | v6 `TBYearEnd` |
| `server/engine/year-end.ts` | Close posting, cancel reset, P&L journal names |
| `server/contracts.ts` | `period.year_end` action, payload, write + admin |
| `server/engine/service.ts` | Dispatch, P&L exclusion, cancel hook |
| `server/mcp.ts` | Tool description |
| `scripts/taikun/handoff.mjs` | Action list matches `contracts.actions` |
| `web/app.js` | Thin year-end control on Settings |
| `server/tests/ye1-year-end.test.ts` | Independent close fixtures |
| `docs/BUILD-PLAN.md` | Year-end close = Implemented; not deployed after green check |

---

### Task 1: Schema, contract, and failing close test

**Files:**
- Modify: `scripts/taikun/service-schema-version.json`
- Modify: `server/engine/migrations.ts`
- Modify: `server/contracts.ts`
- Modify: `scripts/taikun/handoff.mjs`
- Test: `server/tests/ye1-year-end.test.ts`

**Interfaces:**
- Consumes: existing `period.close`, `document.create` / `document.submit`
- Produces: `period.year_end` payload `{ yearEnd, reason, idempotencyKey }`

- [ ] **Step 1: Write the failing test**

Independent fixture: debit Office Expenses `40.00`, credit Test Bank; debit Test Bank `100.00`, credit Service Revenue. Expected net income `60.00`.

```ts
test('year-end posts net income to Retained Earnings and locks the year', async () => {
  // configure 2026-01-01..2026-12-31
  // post the two journals
  // bookkeeper period.year_end is 403
  // yearEnd 2026-12-30 is refused
  // admin period.year_end 2026-12-31 succeeds
  // live ledger: Office Expenses 0, Service Revenue 0, Retained Earnings credit 60.00
  // period.list includes 2026-12-31
  // second close with a new key is refused
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `npm run build && node --test dist/tests/ye1-year-end.test.cjs`

Expected: FAIL — unknown action `period.year_end`.

- [ ] **Step 3: Add v6, the action, and the empty dispatcher**

`TBYearEnd`: `yearEnd` primary, `journalName`, `actor`, `created`.

Add `period.year_end` after `period.close` in `actions`, `writeActions`, and `adminActions`.

- [ ] **Step 4: Run the test**

Expected: still FAIL on posting assertions until Task 2.

- [ ] **Step 5: Commit**

```bash
git commit -m "$(cat <<'EOF'
feat: admit period.year_end and the year-end service table

EOF
)"
```

---

### Task 2: Post the closing journal

**Files:**
- Create: `server/engine/year-end.ts`
- Modify: `server/engine/service.ts`

**Interfaces:**
- Consumes: `BankPoster`-style nested `document.create` / `document.submit`
- Produces: `{ yearEnd, journalName, beginningRetainedEarnings, netIncome, endingRetainedEarnings }`

Rules from spec §4.2–4.3:

1. Company configured.
2. `yearEnd ===` calendar day of `AccountingSettings.fiscalYearEnd`.
3. No draft of an admitted submittable schema with `date <= yearEnd`.
4. `Retained Earnings` exists, Equity, not a group.
5. No `TBYearEnd` row for that `yearEnd` (replay uses the receipt).
6. Sum live ledger through `yearEnd` by Income and Expense leaf.
7. Skip zero nets. Credit Retained Earnings for net income. Debit it for a loss.
8. Journal date `yearEnd`, `referenceNumber` `YEAR-END-<year>`, `userRemark` = reason.
9. Insert `TBYearEnd` and `TBPeriodLock` through `yearEnd` if missing.

- [ ] **Step 1: Implement `closeYear` and dispatch `period.year_end`**
- [ ] **Step 2: Run YE1 tests**

Expected: PASS posting and lock tests.

- [ ] **Step 3: Commit**

```bash
git commit -m "$(cat <<'EOF'
feat: post year-end income and expense into Retained Earnings

EOF
)"
```

---

### Task 3: Report rules and cancel

**Files:**
- Modify: `server/engine/service.ts` `report.run` and `document.cancel`
- Modify: `server/engine/year-end.ts` `yearEndJournalNames`, `resetYearEndAfterCancel`

**Interfaces:**
- Profit and Loss: after ledger load, drop rows whose `referenceName` is in `TBYearEnd.journalName`.
- Trial Balance, Balance Sheet, General Ledger: no exclusion.
- Admin cancel of the close journal clears `TBYearEnd` in the same transaction.

- [ ] **Step 1: Tests**

- P&L still shows Office Expenses and Service Revenue after close.
- Trial Balance after `2026-12-31` has those leaves at zero and Retained Earnings `60.00`.
- Cancel with reason returns P&L and equity to the pre-close state.
- A new close with a new key can run after cancel.

- [ ] **Step 2: Implement exclusion and cancel reset**
- [ ] **Step 3: Run YE1 + `npm run check`**
- [ ] **Step 4: Commit**

---

### Task 4: Thin Settings control and close-out

**Files:**
- Modify: `web/app.js` Settings
- Modify: `server/mcp.ts`
- Modify: `docs/BUILD-PLAN.md`
- Modify: `scripts/taikun/browser-check.mjs` if a visible heading is added

- [ ] **Step 1: Admin Settings form: year-end date, reason, `period.year_end`**
- [ ] **Step 2: Browser check still has one `h1` per view**
- [ ] **Step 3: Full gate**

```bash
npm run check
git diff --check
BOOKS_BROWSER_CHANNEL=chrome npm run test:browser
```

- [ ] **Step 4: Commit. Do not merge unless asked. Do not deploy.**

## Self-review

**Spec coverage:** §4.1 action → Task 1. §4.2 preconditions and §4.3 posting → Task 2. §4.4 reports and §4.5 cancel → Task 3. Tabler / BUILD-PLAN → Task 4.

**Placeholders:** none.

**Type names:** `period.year_end`, `TBYearEnd`, `closeYear`, `yearEndJournalNames`, `resetYearEndAfterCancel` stay the same in later tasks.
