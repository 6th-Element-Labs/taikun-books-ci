# Taikun Books — next layers: scope

**Date:** 2026-09-16
**Status:** Scoping. Order approved by the owner: users and logins, then receipts (per user), then forecasting, then reports and charts. Bank and card connectors are scoped here and deferred.
**Revised:** 2026-09-16 08:30 NZST. Added layer U (users and logins, the Plan and Pulse pattern) and per-user receipts in R.
**Follows:** `docs/BUILD-PLAN.md`, L1 shareholder advances (`2026-09-16-taikun-books-shareholder-advances-design.md`)

Taikun Books is an agentic QuickBooks. Each layer below states the bar (what QuickBooks Online, Expensify, or Model Optic does for the job), what Books does today, the scope, the agent surface, what is out, and the acceptance test. Each layer becomes its own design spec and plan before code. This document fixes the order and the boundaries.

## 0. Where we are

Live on `books.taikunai.com`: ledger, journals, bills, invoices, payments, US chart, bank feed by statement file with Match / Add / Exclude / Reconcile, evidence store with `books@taikunai.com` intake (text extraction, no LLM), year-end close, four reports (General Ledger, Trial Balance, P&L, Balance Sheet), backups on the VM. Every operation is on HTTP and MCP with roles, idempotency, and audit receipts. Real data: 1,456 founder-paid advances, $531,746.40, against `Shareholder Loan – S. Ridder`.

Not live: per-user logins (access is one shared access key per role), live bank connection, receipt extraction into entries, rules, budgets, forecasts, cash flow and aging reports, charts, off-host backup, accountant login.

## 1. Order

| # | Layer | Why this position |
| --- | --- | --- |
| U | Users and logins | Per-user receipts need per-user identity. Replaces the shared access key with username and password logins, invitations, and per-user agent tokens, on the same contract Plan and Pulse use. |
| R | Receipt and expense intake, per user | Owner's first product pick. Closes the loop the D1 mailbox opened. Each person sees and edits only their own receipts; the bookkeeper posts. |
| F | Forecasting and scenario planning | Owner's long-standing want. Needs actuals by month, which the ledger now has. Investor and board use. |
| P | Reports to QBO parity, and charts | Cash flow, aging, by-month, budget vs actual. Budget vs actual depends on F. Charts sit on the same report data. |
| C | Bank and card connectors | Deferred by the owner. Scoped so the adapter contract is fixed before R and P build on the bank feed. |

One cross-cutting item goes before U ships to production: **off-host backup**. The only copies of the books are on one VM. R adds more real data. Section 7.

## 2. U — Users and logins

### Bar

Plan (`plan.taikunai.com`) and Pulse already do this the same way: a `users` table (username, email, display name, role, salted PBKDF2 password hash), invitations by email with an expiring token that sets the first password, a signed HttpOnly session cookie with expiry and a CSRF token, `/api/login`, `/api/logout`, `/api/session`, `/api/me/password`, `/api/invitations/accept`, an admin user list with create, invite, update, disable, and reset, and per-user agent tokens (`/api/mcp-tokens`) so an agent acts as a named user. QuickBooks Online: named users with roles, invited by email.

### Books today

`auth.json` holds principals (`owner`, `system:inbox`, `agent:bookkeeper`) with bearer access keys. The web UI logs in by pasting the key. There is no username, no password, no invitation, and no way for a second person to have their own identity without the operator making a key on the host.

### Scope

**Same contract as Plan and Pulse, in Node.** Books is one Node process with SQLite; Plan and Pulse are Python. Books implements the same schema and endpoints rather than importing their code. Field names, cookie shape, and endpoint paths match so a later shared Taikun identity service can front all three without a rewrite (open decision 6).

- **Schema v8:** `TBUser` (id, username, email, displayName, role, passwordHash `pbkdf2_sha256$iterations$salt$digest`, disabled, created), `TBInvitation` (email, username, role, tokenHash, expires, acceptedAt, invitedBy), `TBUserToken` (per-user agent tokens: userId, label, tokenHash, created, revoked). The existing `auth.json` principals migrate into `TBUser` and `TBUserToken` (owner becomes the first admin user; `system:inbox` and `agent:bookkeeper` become service tokens owned by the admin).
- **Roles:** `admin`, `bookkeeper`, `reader` as today, plus `submitter`. A submitter can log in, see and edit only their own receipts and drafts, and change their own password. A submitter cannot see the ledger, reports, other people's receipts, or the bank feed.
- **Login:** username and password. Signed HttpOnly `books_session` cookie, 12-hour TTL, CSRF token on every write from the browser. Failed logins are rate limited per username and per address. Passwords hashed with PBKDF2-SHA256 at 210,000 iterations, as in Plan.
- **Invitations:** an admin invites by email and role. The mail goes out from the Books mailbox. The link opens a page that sets the password once. Expired or used links fail closed.
- **Per-user agent tokens:** any user can mint tokens for their own agents at their own role or lower. Every operation records the user, and the token label, in the audit receipt. The shared per-role access keys are retired after migration.
- **Admin screen:** Settings → Users: list, invite, change role, disable, force password reset, see and revoke tokens.
- **MCP:** unchanged transport; the bearer is now a per-user token. `company.status` and the contract endpoint report the acting user.

### Agent surface

`user.list`, `user.get` (admin); `user.invite`, `user.update`, `user.disable`, `user.resetPassword` (admin); `me.get`, `me.changePassword`, `me.tokens.list/create/revoke` (any user, for self). HTTP endpoints `/api/login`, `/api/logout`, `/api/session`, `/api/me/password`, `/api/invitations/accept` match Plan and Pulse.

### Out

Single sign-on, Google or Microsoft login, two-factor, SCIM, a shared identity service across Plan, Pulse, and Books (open decision 6). Row-level rules beyond "own receipts" (for example per-project visibility).

### Acceptance

The owner logs in with a username and password and has admin. A second person is invited by email, sets a password, logs in as a submitter, sees an empty receipts page and nothing else, and gets 403 on every ledger, report, and bank operation over HTTP and MCP. An admin disables that user and the session and tokens stop working within one request. The old access keys no longer authenticate after migration. Audit receipts show the user on every write.

### Increments

U1 schema, users, login, sessions, migration of `auth.json`, admin user operations. U2 invitations by mail, per-user tokens, Settings → Users screen, retirement of shared keys.

## 3. R — Receipt and expense intake, per user

### Bar

Expensify: forward or photograph a receipt; SmartScan reads merchant, date, total, currency, category; an expense is created with the image attached; duplicates are flagged; the expense waits for approval; card charges auto-match. QuickBooks Online Receipt Capture: email or upload a receipt; OCR reads vendor, date, total, tax; QBO suggests a match to a bank transaction or a category; the bookkeeper reviews and adds. Neither posts to the ledger without a human accept, unless a rule says so.

### Books today

`books@taikunai.com` mail and attachments are stored (`TBMailMessage`, `TBEvidence`) with plain-text extraction. Attaching evidence to a record is manual. Nothing is read into an entry.

### Scope

**Owner of a receipt.** Every receipt belongs to one user. Mail intake sets the owner from the sender address matched to `TBUser.email`; an unknown sender lands in an unassigned queue that only bookkeepers see, and a bookkeeper assigns it. Web upload sets the owner to the logged-in user. Ownership is enforced in the operations, not only in the screen: a submitter's `expense.draft.list` returns only their rows, and `expense.draft.get` on another user's draft is 404.

**Intake.** Reuse `books@taikunai.com`. A receipt is any message or upload with a PDF or image attachment, or a body that reads as a receipt. No second address. Web upload already exists (`evidence.ingest`). Each user forwards from their own address, so the owner is known.

**Extraction.** An LLM reads the stored evidence (text for PDFs with text; the image for scans and photos) and returns one structured draft per receipt:

| Field | Note |
| --- | --- |
| `vendor` | Normalized display name |
| `date` | Receipt date |
| `total`, `currency` | Grand total as charged. USD only in this increment; other currencies are stored and flagged, not posted |
| `tax` | If shown |
| `summary` | One line of what was bought |
| `paidWithHint` | Card last four, "cash", "bank transfer", or unknown |
| `suggestedAccount` | An expense account from the live chart, chosen from the chart list plus this vendor's past postings |
| `confidence` | Per field, 0 to 1 |
| `evidenceId`, `messageId` | Provenance |

Every LLM call is written to `TBLlmCall`: model, prompt hash, tokens, cost, latency, evidence id, outcome. Prompts live in the repo. The model and key come from host env. The provider must offer a zero-retention API mode; the choice of provider and model is an open decision (section 8).

**My Receipts (submitter page).** Each user has one page: their receipts, newest first, with the image beside the fields. A submitter can fix vendor, date, total, and summary, pick the category from the expense accounts (shown with plain names), mark how they paid (company card, personal, unknown), add a note, and withdraw a receipt they sent by mistake. A submitter cannot post, cannot see other users' receipts, and cannot see the ledger. Status on each row: received, extracted, needs your fix (low confidence), waiting for bookkeeper, posted, rejected with the bookkeeper's reason.

**Review queue (bookkeeper).** Inbox tab "Expenses": all users' drafts, filter by user and status, the receipt image beside the fields. Actions: Accept (posts), Edit then Accept, Reject with reason (the submitter sees it), Merge (duplicate of an existing draft or entry), Assign (unassigned to a user). Nothing posts without Accept. No Auto-Add rules in this layer (the Books rule defers rules to a later package). The queue shows confidence so low-confidence fields draw the eye.

**Accept, owner decision 2026-09-26.** Both. The owner can Accept on the Receipts page. An authorized agent can Accept by `expense.draft.accept`, one draft at a time. A receipt appears on the page as soon as it is extracted. The ledger changes only on Accept. A submitter cannot Accept. For mail owned by `steve@taikunai.com`, the agent Accepts a clean draft (known sender, USD, confidence high, not a duplicate). The owner can Accept any draft, including a low-confidence row, a duplicate, or an unassigned sender. The agent does not Accept those. There is no silent post.

**Posting.** Accept creates one of:

- A `JournalEntry` `Dr <expense account> / Cr <paid-with account>` when the receipt is paid. The paid-with account follows the draft's "how paid": company bank account; a card liability account under `Credit Cards`; or, for a personal payment, the person's liability account: `Shareholder Loan – S. Ridder` for the founder, `Employee Reimbursements Payable:<user>` for anyone else (created on first use). Paying a reimbursement later is a `Payment` against that account, the QuickBooks way.
- A `PurchaseInvoice` against the vendor when the receipt is an unpaid invoice.

The evidence is attached to the posted record automatically. The draft keeps the record name.

**Duplicates.** A fingerprint (vendor, date within 2 days, total) is checked against open drafts, posted entries, and bank review lines. A hit marks the draft "possible duplicate" with the match. It does not block Accept.

**Bank feed link.** When a bank or card line later matches a posted receipt entry on amount and date, the B2 Match path links them instead of creating a second entry. This uses the existing suggest and match code.

**Vendor memory.** The suggested account comes from the chart and from this vendor's prior accepted drafts. This is a suggestion, not a rule.

**Schema v9.** `TBExpenseDraft` (with `ownerUserId`, `status`, `howPaid`, `rejectReason`), `TBLlmCall`. `TBEvidenceLink` gains a link to the draft. (v8 is U.)

### Agent surface

`expense.draft.list`, `expense.draft.get`, `expense.draft.update` (own rows for `submitter`; all rows for `bookkeeper` and above); `expense.draft.withdraw` (own, submitter); `expense.draft.accept`, `expense.draft.reject`, `expense.draft.merge`, `expense.draft.assign` (bookkeeper); `expense.extract` to re-run extraction on an evidence id (bookkeeper). Same operations on HTTP and MCP. An agent with a submitter's token sees exactly what that submitter sees. An agent can drain the bookkeeper queue by the same rules as a human: it must call Accept per draft.

### Out

Reimbursement payment runs (ACH batches), mileage, per diem, multi-currency posting, multi-step approval chains, corporate card programs, Auto-Add rules, receipt photo capture app (the phone's mail client is the capture app).

### Acceptance

Forward 30 real receipts from `Taikun/Finance/Expenses/2026` to `books@` from the owner's address, and 5 synthetic receipts from a second invited submitter. Vendor, date, and total correct on at least 27 of 30 without edit. The submitter sees only their 5, edits a category, and gets 404 on an owner draft over HTTP and MCP. Every accepted draft has the evidence attached to the posted record. Zero posts without Accept. `TBLlmCall` shows a cost per receipt under $0.05. A duplicate forwarded twice is flagged once.

### Increments

R1 extraction, drafts with owners, My Receipts page, bookkeeper queue, agent operations with row-level access. R2 posting including reimbursement accounts, duplicates, bank feed link. R3 acceptance run on real receipts with two users, and the release record.

## 4. F — Forecasting and scenario planning

### Bar

Model Optic: driver-based monthly model with personnel and customer modules; full P&L, balance sheet, and cash flow forecast; actuals pulled from the accounting system each month; variance against plan; scenarios; investor-grade reporting; export to a working Excel model.

The 2027–2029 Flow operating model in Google Sheets is the first workbook reference for implementation. Earlier examples include `Taikun R2Q.numbers` (2026-03) and `Business Model (Annual Subscription).xlsx`, which has assumptions for acquisition, conversion, SaaS tiers, and headcount, plus monthly financials and a top-down revenue model.

### Books today

Planning has saved operating scenarios. The editable Univer workbook increment adds workbook imports, formula editing, and what-if copies. Posted monthly actuals are available from the Books ledger. See the release record for deployed versions.

### Scope

**Model.** One company, monthly buckets, calendar fiscal year, horizon to 60 months. Store named operating drivers and editable workbook formulas in versioned planning records.

- `TBScenario`: name, base scenario link, status (draft, board, archived).
- `TBDriver`: a named assumption with a time series (constant, step, ramp, or explicit months). Types: count, money, percent, months.
- `TBForecastLine`: computed monthly amount per account per scenario, with the driver path that produced it.

**Modules** (each a deterministic function from drivers to account lines):

- Customers: new customers per month by channel, churn, tier mix, price per tier, wells per customer, ramp to full billing, collection lag. Produces revenue and accounts receivable.
- Personnel: hires by role and start month, salary, benefits and payroll tax load, contractor vs employee. Produces payroll accounts and the headcount series.
- Operating expenses: per account, one of fixed per month, per head, percent of revenue, or explicit. Seeds from the trailing actuals of that account.
- Capital: equity rounds, the shareholder note (draws, rate, accrual), other debt. Produces equity, liabilities, interest.
- Cash: opening balances from the ledger at the forecast start, collection and payment lags. Produces the cash line and runway.

**Actuals and variance.** Build this first. Map monthly workbook rows to the relevant posting accounts and choose the sign and period basis for each line. Use Books ledger entries through a fully closed month. Show actual, approved budget, and the applicable last approved forecast side by side. Show dollar and percentage variances against both, with a blank percent for a zero baseline. Click a line's actual or variance to see the underlying posted transactions and open the source documents. Save an explanation by period and line. Preserve each approved reference with its version and effective period so forecast accuracy remains measurable.

**Monthly roll-forward.** Create a dated draft from a saved scenario after closing a month. Carry forward the future formulas and assumptions, use closed actuals in the rolling view, and rebase projected cash on the last closed cash balance. Keep the prior forecast available for comparison. Closing, rolling, and approving are independent actions.

**Scenarios and AI review.** Copy the base into a named draft, change drivers, and compare formulas, values, margin and cash with the source version. Human and MCP saves create attributed, restorable revisions. An authorized human explicitly approves the selected version as a budget or official forecast. Keep approved versions fixed for historical comparison. AI can edit drafts live and preview the changes before approval.

**Reusable workbook drivers.** Use consistent editable tables for deal starts, contract term and price, billing and collection timing, delivery costs, and headcount start and cost. Enter each deal or hire once, and use shared formulas to produce monthly billings, earned revenue, deferred revenue, collections, and costs. Imported models can bind their existing driver and output rows.

**Import.** Map assumptions from the reference workbook into named drivers and retain the source version. Reuse the mapping across workbook revisions and map other model sources explicitly.

**Output.** Generate P&L, balance sheet, and cash flow views from the same workbook and mapped actuals by month, quarter, and year. Sum flows, use period-end balances, and recalculate margin from period totals. Build a dated board view with runway, cash low point, and the largest variances. Export that view as PDF and download a working Excel model with editable inputs and recalculating formulas.

### Agent surface

`forecast.scenario.list/create/copy/freeze`, `forecast.driver.list/set`, `forecast.run`, `forecast.compare`, `forecast.variance`, `forecast.export`. An agent answers "what if we hire two engineers in Q2 2027" by copying the scenario, setting the personnel driver, running, and returning the delta on cash, runway, and net income. The arithmetic is in the engine, never in the model's prose.

### Out

Monte Carlo, multi-entity consolidation, foreign currency, tax provision modeling, cap table math (a separate tool owns the cap table).

### Acceptance

The imported Base case reproduces the Flow workbook's monthly revenue, direct costs, operating expenses, and closing cash within the workbook's rounding conventions. The margin what-if reproduces the workbook's changes to pricing and delivery costs. A scenario with two hires from April 2027 changes payroll, profit, and cash by the expected amounts. Variance for a closed month equals ledger actuals minus plan to the cent. The exported Excel model opens, matches the scenario totals, and recalculates when an input changes.

Run an end-to-end Flow acceptance when a closed month overlaps the model. Approve the Base budget and monthly forecast, reconcile a visible variance to its Books postings, record the explanation, and roll forward. Move one Industrial deal three months in a draft and verify the resulting collection, earned revenue, gross margin, and cash low point. Review the formula changes and confirm the dated board export and the working Excel workbook agree with the selected scenario.

### Increments

F1 model store, drivers, opex and personnel modules, run and compare. F2 customers and capital modules, cash and runway, import from the spreadsheet. F3 actuals, variance, rolling forecast. F4 export, investor pack, charts.

#### F1 operating plan

Planning in Books starts with a saved USD scenario spanning 1 to 60 months. Its inputs are opening cash, starting revenue, monthly revenue growth, direct costs as a share of revenue, collection delay, fixed non-payroll operating expenses, and dated groups of hires at their fully loaded cost. The first payroll month is the hire's start month. The cash projection collects forecast revenue after the specified delay, pays costs as they are incurred, and starts with the entered cash balance and zero outstanding forecast receivables. The cash projection covers these operating assumptions before financing and tax.

Scenario writes use the Books engine's transaction, audit, and idempotency flow. Readers can run and compare. Writers can create, copy, and update a draft with a version precondition. Administrators can freeze the assumptions and calculated results. Copies record the source scenario and version. The comparison indicates the versions when the current baseline differs from the copied version.

Validate the first increment with a synthetic plan and a hiring or collection-delay what-if. Verify the monthly amounts and differences, retention across restart, frozen-result stability, browser and MCP access, and ledger isolation. The next increments add the Flow workbook's customer and contract drivers, workbook parity, ledger actuals, full statements, and exports.

#### Editable planning workbooks

Planning includes a saved workbook catalog and the open-source Univer Sheets editor. Create a blank workbook or upload one or more Excel files. Each imported workbook retains its worksheets, cell values and formulas. The user can type formulas directly in the grid, save changes, copy a version as a what-if and compare changed cells and calculated values.

The embedded editor is the Univer component inside the Tabler shell. Books persists the snapshots and recalculates formulas with the same Univer engine in a bounded Node worker. The browser and MCP share versioned workbook operations. The editor refreshes from a newer saved version when its local workbook is clean and preserves unsaved changes when there is a conflict.

The upload supports .xlsx workbooks up to 4.5 MB, 24 worksheets, 2,000 rows and 200 columns per worksheet, and 30,000 populated cells. It imports cell contents and basic number formats. Forwarding a workbook by email is separate intake work.

The workbook workflow exposes ledger mapping, variance and transaction detail, explanations, monthly roll-forward, scenario review and restore, and statement and file exports through the shared Books operation contract. For the Flow reference, map the 36 monthly Forecast columns beginning at G. Choose the posting accounts explicitly. A shared Books account contributes all its postings, so a Flow-specific actual requires a Flow-specific account mapping. Unmapped lines remain forecast-only.

## 5. P — Reports to QBO parity, and charts

### Bar

QBO standard reports a small business uses: Profit and Loss (by month, by quarter, comparison), Balance Sheet, Statement of Cash Flows, A/R Aging Summary and Detail, A/P Aging Summary and Detail, General Ledger, Trial Balance, Journal, Transaction List by Date and by Account, Expenses by Vendor, Sales by Customer, Budget vs Actuals, 1099 Transaction Detail, Reconciliation Report, Audit Log.

### Books today

General Ledger, Trial Balance, Profit and Loss, Balance Sheet. No charts.

### Scope

| Report | Note |
| --- | --- |
| Statement of Cash Flows | Indirect method from the ledger. Needed for F and for investors |
| A/R Aging, A/P Aging | Summary and detail, buckets 0–30, 31–60, 61–90, 90+ |
| P&L by month and quarter, prior-period comparison | Column options on the existing report |
| Budget vs Actuals | Reads the board scenario from F |
| Expenses by Vendor, Sales by Customer | From parties on bills and invoices |
| Transaction List by Account and by Date | The drill-down every other report links to |
| 1099-NEC summary | Contractors paid $600 or more in a calendar year, by vendor, with the payment list |
| Reconciliation Report | Per statement reconcile, from B3 data |
| Audit Log view | From `TBAudit`, filterable by actor and action |

**Charts.** A dashboard page on the existing Tabler layout: income vs expenses by month, cash balance over time, top expense accounts this year, A/R and A/P aging bars, and, once F exists, burn and runway with plan overlay. Each chart is a report query with a chart type; no separate data path. Chart library vendored and pinned, no CDN. The owner is unsure which charts matter; the dashboard ships with these five and each is removable.

### Agent surface

All reports through the existing `report.run` and `report.export` with new report names and filters. `dashboard.summary` returns the five chart series as JSON for an agent or a board deck.

### Out

Sales tax reports, payroll reports, inventory reports, class and location tracking, custom report builder.

### Acceptance

For each report, a synthetic company with known entries produces the expected figures, and the CSV export equals the screen. On the live company, cash flow for 2026 to date reconciles to the change in the bank balance once SVB statements are imported. 1099 summary lists Model Rocket with the correct total.

### Increments

P1 cash flow, aging, transaction lists. P2 by-month P&L, vendor and customer reports, 1099, reconciliation report, audit log view. P3 dashboard and charts, budget vs actuals after F3.

## 6. C — Bank and card connectors (deferred)

### Bar

QBO connects to banks and cards, pulls transactions daily, and puts them in the bank feed for Match / Add / Exclude. Card accounts are liability accounts; card payments are transfers.

### Books today

Statement file import (CSV, OFX) into the same bank feed. Match, Add, Exclude, Reconcile exist. The `BUILD-PLAN` names a "named third-party gateway and ActionEngine adapter contract".

### Scope when resumed

- **Adapter contract.** `ConnectorPort`: `listAccounts()`, `pullTransactions(account, since)`, `health()`. Each provider is one adapter behind it. The bank feed consumes adapter output exactly as it consumes a file import: review lines with provider transaction id plus fingerprint for dedupe.
- **Provider.** One aggregator for US coverage: Plaid, Teller, or MX. Plaid covers SVB, Amex, and Citi; Apple Card has no aggregator feed and stays on monthly statement export from Wallet. Provider choice, pricing per connected account, and data-handling terms are the decision.
- **Accounts.** SVB checking as `Bank Accounts`. Each card as a child of `Credit Cards`. Card charges Add to expense against the card; card payments Match to the bank transfer.
- **Sync.** Nightly pull by the in-process scheduler (same pattern as the mailbox poll) plus a manual `bank.sync`. Credentials in host env. Webhooks optional.
- **Agent surface.** `bank.sync`, `connector.status`, `connector.accounts`. Same roles as the bank feed.

### Out

Payments initiation, bill pay, payroll funding, multi-entity.

### Acceptance

A day's SVB transactions appear as review lines the next morning, dedupe holds across a re-pull, and a monthly card statement reconciles against the pulled lines.

### Increments

C1 adapter contract and one provider with SVB. C2 cards and reconcile.

## 7. Cross-cutting

- **LLM policy.** Extraction and suggestion only. No post without Accept until a later rules package. Every call logged with cost. Prompts in the repo. Provider with zero-retention API mode. The shared LLM gateway in ActionEngine is the reference pattern; Books calls the provider directly because it is a separate Node process, and logs to its own table.
- **Agent first.** Every new capability ships on HTTP and MCP at the same time, with idempotency keys, roles, and receipts, before it gets a screen. After U, every agent token belongs to a named user and the audit shows that user.
- **Off-host backup.** Before R goes to production: nightly copy of the verified backup to an S3 bucket in another region, 30-day retention, one documented restore drill. Small. Do it first.
- **Tests.** Synthetic receipts, synthetic models, synthetic companies. Real receipts and real actuals only in acceptance runs against production, recorded in `docs/HOSTING.md`.
- **Thin client.** Tabler and Bootstrap classes only. Charts through a vendored, pinned library. No per-page CSS.

## 8. Sequence and size

| Step | Increments | Size |
| --- | --- | --- |
| Off-host backup | 1 | Small, one day |
| U users and logins | U1, U2 | Medium, one week |
| R receipts, per user | R1, R2, R3 | Medium, one to two weeks |
| F forecasting | F1, F2, F3, F4 | Large, three to four weeks |
| P reports and charts | P1, P2, P3 | Medium, two weeks; P3 after F3 |
| C connectors | C1, C2 | Medium, when resumed |

Bookkeeping work that runs alongside and needs the owner: sign the note and book interest; import SVB statements and reconcile; clear the 45 under-review charges; file 2023–2025 returns.

## 9. Open decisions

1. LLM provider and model for receipt extraction. Recommendation: one provider with a vision-capable model and a zero-retention API mode, pinned by name in host env.
2. Default paid-with account for founder-forwarded receipts. Recommendation: `Shareholder Loan – S. Ridder` until card and bank feeds exist.
3. Forecast horizon and start. Recommendation: monthly, 60 months, start 2026-01 with 2026 actuals to date.
4. Connector provider, when C resumes.
5. Which five charts stay on the dashboard after the owner sees them.
6. Shared identity across Plan, Pulse, and Books. Today each product has its own `users` table on the same contract. A later shared Taikun identity service (one login for all three) is possible because the contracts match. Not in this roadmap.
7. Who the first submitters are (names and emails), so U2 invitations and the R3 acceptance run use real people.

## 10. Next action

Off-host backup first (one day). Then brainstorm and write the U1 design spec (users, login, sessions, migration), then its plan, then build. R1 follows U.
