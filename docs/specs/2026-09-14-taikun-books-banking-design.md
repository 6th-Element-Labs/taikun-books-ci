# Taikun Books — Banking (QuickBooks Bank Feed and Reconcile)

**Date:** 2026-09-14  
**Status:** Approved product bar; ready for implementation packages after spec review. This document does not dispatch code or a live import.  
**Depends on:** `docs/specs/2026-09-14-taikun-books-engine-service-design.md` (E1–E8 on `main`)  
**Does not replace:** engine contracts, YE1, documents, live bank gateways, or a named release.

## 1. Product bar

Taikun Books is an agentic QuickBooks. Banking in this increment must be as good as QuickBooks Online Bank Feed and Reconcile for one US/USD company. An authorized agent is a first-class operator: the same accept and reconcile rules run on HTTP and MCP.

Do not ask whether to copy QuickBooks. Copy the job. Then make the job callable.

Recording a payment is not executing a bank payment. Add writes books only.

Implementation is not deployment. Tests use synthetic files. A later assigned task may import a real SVB statement.

## 2. What already exists

- One company, one `taikun.sqlite`, Express, MCP `books_*`, Tabler thin client.
- `company.configure` creates a Bank account from `bankName`. That label is not a bank connection.
- Writable documents already include `Payment` and `JournalEntry`. Submit posts the ledger.
- `period.close` is a date lock. It is not a bank reconcile.
- `connections.status` is a placeholder. It does not import.
- The inherited desktop importer is for masters (parties, items). It is not a bank feed.
- US chart already has `Owner Draws`. It does not have `Owner Contributions`.

## 3. Approaches (locked)

| Approach | Verdict |
| --- | --- |
| **A. Service Bank Feed on the existing engine** — store imported lines, Match / Add / Exclude, then statement Reconcile. Add posts through existing `Payment` / `JournalEntry`. New `bank.*` actions. | **Chosen.** Same shape as QuickBooks. One SQLite file. Agents and the browser share the service. |
| B. Import as draft `Payment` rows only | Rejected. No For Review queue, no Exclude, no statement-balance Reconcile. Worse than QuickBooks. |
| C. Separate banking process or database | Rejected. Breaks one-company, one-file, one-queue. |

Live Plaid/SVB API, Auto-Add rules, ActionEngine connectors, and email attachments are later packages. They write into the same `TBBankLine` store.

## 4. QuickBooks jobs this increment must match

### 4.1 For Review

Import lands in **For Review**. Import does not post.

Each line is one economic bank movement: date, signed amount (out negative or a debit/credit pair), payee text, memo, bank account, source fingerprint.

Re-import of the same fingerprint is a replay. It does not create a second line. A new `idempotencyKey` does not make the same bank event a new event (engine spec §6.3).

### 4.2 Match

**Match** links a For Review line to one existing submitted `Payment` or `JournalEntry` that already hits the same bank account.

Rules:

- Amount must match the bank movement.
- Document date must be within 3 days of the bank date, unless the actor passes an explicit override reason (3–500 characters).
- The document must not already be matched to another live bank line.
- Match does not create a second posting.

The service must **suggest** candidates (amount + date window + unmatched). Suggestion is not accept. An actor calls `bank.match`.

### 4.3 Add

**Add** creates and **submits** a `Payment` or `JournalEntry` in the same company transaction as the match row. There is no bank-feed draft. This is QuickBooks Add, not a parked draft.

Mapping. The inherited `Payment` model requires a `party`, and its `Pay` / `Receive` accounts are restricted to Payable / Receivable control accounts. `Payment` is therefore only the AR/AP path. Every other Add is a `JournalEntry`.

| Bank line | Books document |
| --- | --- |
| Money out to an expense account (no invoice) | Submitted `JournalEntry`: debit the category account, credit the bank |
| Money in to an income account (no invoice) | Submitted `JournalEntry`: debit the bank, credit the category account |
| Money in from a customer with open invoices | Submitted `Payment` (`Receive`, `party` required): debit the bank, credit Accounts Receivable |
| Money out to a supplier with open bills | Submitted `Payment` (`Pay`, `party` required): debit Accounts Payable, credit the bank |
| Bank-to-bank transfer | Submitted `JournalEntry` (both Bank accounts) |
| Owner draw (company bank paid a personal cost) | Submitted `JournalEntry`: debit `Owner Draws`, credit the bank |
| Owner contribution (owner put money in the company bank) | Submitted `JournalEntry`: debit the bank, credit `Owner Contributions` |

Add requires a category account for a journal, or a `party` and `paymentType` for a payment. The service does not invent a category or a party. If the actor cannot classify the line, it stays For Review.

A `Payment` created by Add is not applied to a specific invoice in this increment (the inherited `PaymentFor` child table stays empty). It settles the party's control-account balance; invoice-level application is listed in §12.

Cancel of an Add-created document uses existing `document.cancel` with a reason. In the same transaction the bank line returns to `review` and clears `documentSchema` / `documentName`. The actor may Match or Add again.

### 4.4 Exclude

**Exclude** keeps the line out of the books. Use it for “not company” (personal on a company statement that must not hit equity or P&L). Reason is required (3–500 characters).

Excluded lines do not clear in Reconcile until an actor includes them again. First increment: admin may undo Exclude with a reason; the line returns to For Review.

### 4.5 Reconcile

Reconcile is the QuickBooks statement step. It is not Add and it is not `period.close`.

Inputs: bank account, statement date, statement ending balance, the set of matched/added lines to clear.

- Beginning balance is the last successful reconcile ending balance for that account, or `0.00` if none.
- Cleared movement + beginning must equal the statement ending balance.
- Finish only when the difference is `0.00`. Do not finish with a plug.
- Store `TBBankReconcile`. Mark cleared lines. Do not change `period.close`.
- No unreconcile in this increment (same policy as no period unlock).

### 4.6 Owner-funded treatment

| Case | Action |
| --- | --- |
| Not a company event | Exclude |
| Company bank paid a personal cost | Add → `Owner Draws` |
| Owner deposited personal funds into the company bank | Add → `Owner Contributions` |
| Owner paid a company cost from a personal account | `bank.add` with `funding: 'owner'`: debit the expense, credit `Owner Contributions`. No bank line. |

Add `Owner Contributions` as an Equity leaf on the US chart (`accountType` Equity), next to `Owner Draws`. Do not rename `Capital Stock`.

## 5. Service model

Service tables (not public `document.*` schemas):

```text
TBBankLine
  name, bankAccount, date, amount, payee, memo,
  sourceFingerprint, sourceLabel, raw, status,
  documentSchema, documentName, excludeReason,
  created, actor

TBBankReconcile
  name, bankAccount, statementDate, beginningBalance,
  endingBalance, lineNames, actor, created
```

`status`: `review` | `matched` | `added` | `excluded` | `cleared`.

`sourceFingerprint` is `sha256` of the bank account name, ISO date, canonical amount, and OFX `FITID` when present. Without a `FITID`, it is the normalized raw row plus that row's occurrence ordinal within the file (`#1`, `#2`, …), so two identical rows in one statement stay two bank events and re-importing that statement replays both. Physical uniqueness is on `sourceFingerprint`.

Without `FITID` the fingerprint cannot tell a repeated statement from a genuinely repeated transaction that lands in a later file with the same date, amount, payee and memo. That is the same limit QuickBooks CSV import has. Prefer OFX/QFX from the bank when available.

Money is parsed from the file as a decimal string into integer cents. No amount passes through a JavaScript floating-point number (engine spec §8.3).

Do not expire bank lines. Receipts for `bank.*` writes use the existing composite actor + `idempotencyKey` rule.

## 6. Public contract

Keep the current 17 actions. Add these:

| Action | Role | Effect |
| --- | --- | --- |
| `bank.import` | bookkeeper, admin | Parse CSV or OFX/QFX. Insert new fingerprints. Replay known fingerprints. |
| `bank.list` | reader, bookkeeper, admin | Filter by `status`, `bankAccount`, date window. Page limit 200. |
| `bank.suggest` | reader, bookkeeper, admin | Candidates for one line. Read-only. |
| `bank.match` | bookkeeper, admin | Link to an existing submitted Payment or Journal. |
| `bank.add` | bookkeeper, admin | Create + submit Payment or Journal and link. |
| `bank.exclude` | bookkeeper, admin | Exclude with reason. |
| `bank.include` | admin | Undo Exclude. Line returns to `review`. |
| `bank.reconcile` | bookkeeper, admin | Finish a zero-difference statement reconcile. |

HTTP: `POST /api/v1/operations/<action>`.  
MCP: `books_bank_import` and the same underscore rule.

Writes need `idempotencyKey` (existing key grammar). `bank.exclude`, `bank.include`, and date-window match overrides need `reason` (3–500).

`bank.suggest` and `bank.list` are reads. They must not write accounting, audit-committed, or receipt rows (E6 purity).

`connections.status` must report: import admitted, last successful import time, count in `review`. It stays a read.

Do not expose raw SQL, FITID mutation, or child-table writes outside these actions.

## 7. Import formats

Admit two formats in this increment (QuickBooks file import):

1. **OFX / QFX** — prefer `FITID` in the fingerprint.
2. **CSV** — RFC 4180 parsing: quoted fields, embedded commas and doubled quotes are honored; a bank export such as `"AMAZON.COM, INC"` must not shift columns. Header row required. Required columns: `date`, `amount`. Optional: `payee`, `memo`, `fitid`. Date is `YYYY-MM-DD` or `MM/DD/YYYY`. Amount is a signed decimal with at most two decimals, optional `$` and thousands separators, and optional parentheses for a negative; expense is negative. Reject a file that does not parse, has a ragged row, or has an unparseable date or amount; do not silently drop or shift rows.

One import payload names exactly one `bankAccount` (an existing Bank leaf). The file does not pick the ledger account.

Maximum file size: the existing 1 MiB HTTP body limit. Split larger statements across imports.

## 8. Browser

Thin Tabler pages, no new per-page CSS:

- For Review: list, suggest, Match / Add / Exclude.
- Reconcile: statement date, ending balance, clear lines, difference, finish.

The browser calls the same `bank.*` operations. No domain logic in JavaScript.

## 9. Authority and agents

A bookkeeper or admin agent may import, match, add, exclude, and reconcile. A reader agent may list and suggest only.

Routine Bank Feed work does not need a second human approval after the actor is authorized. That is the agentic difference. Category on Add still comes from the actor payload. The service does not guess.

Do not send money, change payees at the bank, or file returns.

## 10. Tests (independent expected values)

Synthetic isolated databases only.

- Re-import of the same OFX `FITID` / CSV fingerprint does not add a line.
- Match posts no new ledger row.
- Add of a $40.00 office expense from Test Bank posts exactly `Office Expenses` debit 40.00 and `Test Bank` credit 40.00, the same ledger as a manually submitted journal.
- Add of a $250.00 customer receipt with `party` posts `Test Bank` debit 250.00 and `Accounts Receivable` credit 250.00 through a submitted `Payment`.
- Owner draw and owner contribution post to equity, not P&L.
- Exclude leaves the trial balance unchanged: the report rows after Exclude deep-equal the rows captured before it, on a company with at least one posting.
- Reconcile refuses a non-zero difference.
- Reconcile at a stated ending balance marks those lines `cleared`.
- Reader cannot Add.
- `bank.list` / `bank.suggest` do not write.
- MCP and HTTP accept the same Add payload and produce the same document + line status.

A green `npm run check` is not a complete-month certification.

## 11. Packages

| ID | Scope | Evidence |
| --- | --- | --- |
| B1 | `TBBankLine`, `bank.import`, `bank.list`, fingerprints, CSV + OFX, `connections.status` counts | Duplicate replay; parse refusals; 200-row page; no ledger writes |
| B2 | `bank.suggest`, `bank.match`, `bank.add`, `bank.exclude`, `bank.include`; `Owner Contributions`; Tabler For Review | Independent Add/Match/Exclude ledger fixtures; cancel-add returns the line |
| B3 | `TBBankReconcile`, `bank.reconcile`, Tabler Reconcile | Zero-difference only; beginning balance chain; no period.lock change |

Do not start B1 until this spec is reviewed. Do not start a live SVB import, a gateway, or Auto-Add rules unless a later task names them.

## 12. Out of this increment

- Live bank API, provider cursors, OAuth.
- Auto-Add categorization rules.
- Cash flow and aged AR/AP reports.
- YE1 year-end close.
- Documents and email attachments on a bank line.
- Matching a deposit to open invoices, or a withdrawal to open bills, and applying an Add-created `Payment` to specific invoices (`PaymentFor`). QuickBooks does this in the bank feed; here it is a later package. Until then, invoice settlement is a manual `Payment` with `for` rows, which Match can then link.
- QBO file export.
- Unreconcile, period reopen, multi-currency, second company.
- Deployment to `books.taikunai.com`.
