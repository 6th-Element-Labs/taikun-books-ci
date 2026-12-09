# Taikun Books — shareholder advances import (L1)

**Date:** 2026-09-16
**Status:** Approved for implementation
**Depends on:** engine service (E8), documents and email (D1)

Taikun Books is an agentic QuickBooks. This increment puts the first real ledger data into the live company: every company expense the founder paid from personal funds, 2023 to date, booked as advances under the Shareholder Revolving Promissory Note. It adds a generic journal CSV importer to the product scripts so an agent or an operator can repeat the job.

## 1. Locked facts

- Company: 6th Element Labs Inc., doing business as Taikun. Fiscal year 2026-01-01 to 2026-12-31 in Books. No year-end lock exists.
- No federal returns have been filed for 2023, 2024, or 2025. There are no prior-year numbers to tie to. The Books ledger becomes the record for all four years.
- Instrument: `Shareholder_Promissory_Note_600K_DRAFT.docx` (Dropbox `Taikun/Finance`). Revolving, cap $600,000, effective 2026-09-14, lender Steven A. Ridder. The draft has no interest rate and no accrual-start choice. It is not signed.
- Source: `Taikun/Finance/Accounting/Taikun_Books_Shareholder_Loan.xlsx`, sheet `Transactions`. 1,457 rows, 2023-03-05 to 2026-09-11, total $541,316.40, equal to Schedule A of the draft note. The 45 under-review charges are not in this sheet.
- Manifest error found in the sheet: `Model Rocket invoice #1373`, $9,570.00, 2024-09-09 appears twice. The source folder holds one QuickBooks Payments confirmation for that invoice. One row is dropped in the export. The import is therefore 1,456 rows, $531,746.40. Schedule A of the draft note must be corrected to that figure before signing. Other same-day repeats (airline tickets, API credit top-ups) are separate charges on card statements and stay.
- Every row is one advance. The entry is always `Dr <expense account> / Cr Shareholder Loan – S. Ridder`. There is no separate note entry.
- One journal entry per row, on the row's date, for all years (approach B, chosen by the owner).
- Interest is not booked in this increment. It waits for the signed note.
- Real company data stays in Dropbox. The repo carries code and synthetic test data only.
- All writes go through the public operations (`document.create`, `document.submit`, `evidence.ingest`, `evidence.attach`) as a `bookkeeper`. No raw SQL against the live database.

## 2. Chart of accounts

The US chart already carries most of the expense accounts. Workbook codes map onto existing Books accounts where the meaning is the same; six accounts are new, added through `document.create` with schema `Account`.

| Workbook code and name | Books account | New? |
| --- | --- | --- |
| 2400 Loan Payable – Shareholder | Shareholder Loan – S. Ridder (Long-term Liabilities, Liability) | yes |
| 6100 Contract Labor – Engineering | Contractors | no |
| 6200 Cloud Hosting | Cloud Hosting (Operating Expenses, Expense) | yes |
| 6300 Software & Subscriptions | Software & Subscriptions (Operating Expenses, Expense) | yes |
| 6400 Telecom & Internet | Telecom & Internet (Operating Expenses, Expense) | yes |
| 6500 Travel | Travel | no |
| 6510 Meals & Entertainment | Meals and Entertainment | no |
| 6600 Insurance | Insurance | no |
| 6700 Legal & Professional Fees | Legal and Professional | no |
| 6800 Office, Mail & Shipping | Office Expenses | no |
| 6900 Marketing & Design | Marketing & Design (Operating Expenses, Expense) | yes |
| 6950 Bank & Card Fees | Bank Fees | no |
| 6990 Other Operating Expense | Other Operating Expense (Operating Expenses, Expense) | yes |

The stock `Cloud and Software` account stays unused. The workbook split (hosting vs subscriptions) is worth keeping, and Books account names cannot be renamed.

Interest accounts (`Accrued Interest Payable – Shareholder`, `Interest Expense – Related Party`) are created in the interest increment, not now.

## 3. Journal CSV contract

The importer reads a CSV with this header:

```
date,description,amount,debitAccount,creditAccount,reference
```

- `date`: ISO `YYYY-MM-DD`.
- `description`: free text, becomes the entry remark (`userRemark`).
- `amount`: positive decimal with two places.
- `debitAccount`, `creditAccount`: exact Books account names.
- `reference`: optional short text (here: the card, `Apple Card`, `Amex`, `Citi`, or `master`), appended to the remark as `Paid with: <reference>`.

An export step reads the workbook `Transactions` sheet and writes `Taikun/Finance/Accounting/shareholder-advances-2023-2026.csv` in this contract, with the account mapping from section 2 applied. The export is a small Python script kept beside the workbook in Dropbox, not in the repo, because it is bound to this one workbook's layout. The CSV, not the workbook, is the import input and stays beside the workbook as the Schedule B source file.

## 4. Importer

`server/journal-import.ts`, exposed as a subcommand of the shipped server bundle so it runs on the host from a release: `node dist/server.cjs import-journal --file <csv> --url <base url> [--dry-run]`. No new dependencies.

- Token from `BOOKS_TOKEN` env (a `bookkeeper` credential).
- Idempotency key per row: `jcsv-` + first 40 hex of `sha256(date|description|amount|debitAccount|creditAccount|n)` where `n` is the count of earlier rows in the file with the same five values. Re-runs and duplicate-but-real rows are both safe. The key does not depend on row order among different rows.
- Per row: `document.create` (`JournalEntry`, `entryType: 'Journal Entry'`, `date`, two `accounts` lines, `userRemark`) with key `<key>-c`; then `document.get` to read the true state (a replayed create returns the stored draft response); if not yet posted, `document.submit` with the returned `name` and `version` and key `<key>-s`.
- Sequential. One writer. Prints progress every 50 rows and a final summary: rows, posted, replayed (already posted on an earlier run), failed, and totals per debit account.
- `--dry-run` parses, validates, and prints the per-account totals without calling the API.
- A failed row stops the run with the row number and the API error. Nothing is skipped silently.
- The row loop is a pure function `importJournalRows({ rows, call, log })`, so tests drive it with `engine.call` and the CLI drives it with `fetch`.

## 5. Evidence

After the import, `evidence.ingest` the note draft (`.docx`) and the workbook (`.xlsx`) and `evidence.attach` both to the earliest advance entry (2023-03-05). Receipts per entry are a later job through the Inbox.

## 6. Verification, before done

Run from the operator machine against `https://books.taikunai.com` as a reader:

- `document.list JournalEntry` total = 1,456 (the company had no journal entries before the run).
- `report.run TrialBalance` 2023-01-01 to 2026-09-14: `Shareholder Loan – S. Ridder` credit 531,746.40; each expense account equals the workbook `Chart of Accounts` balance column under the section 2 mapping, less the dropped row (`Contractors` = 363,670.85, `Office Expenses` = 1,535.95, `Bank Fees` = 1,490.00).
- `report.run BalanceSheet` at 2026-09-14 shows the loan under Long-term Liabilities at 531,746.40. (Found and fixed during this step: the inherited balance sheet reported per-period movement and dropped history before the first column. `reports/BalanceSheet/BalanceSheet.ts` now loads all history to the report end and accumulates each entry into every later column. Equity does not show unclosed net income until the year-end close; that is the inherited design under YE1.)
- Before the bulk run, one 2023-dated entry is posted and read back to prove Books accepts dates before the fiscal year start. Only the period lock (`TBPeriodLock`) blocks dates, and none exists.

## 7. Rollback

Journal entries cancel through `document.cancel` with a reason. Cancelled entries stay in the audit trail. The idempotency keys mean a re-run after a partial failure posts only the remainder.

## 8. Out of scope

- Interest accrual. Needs the signed note with a rate (not below the September 2026 mid-term AFR) and the accrual-start rule.
- The 45 under-review charges.
- Cash the founder wired into the company bank account. The bank feed books those to `Shareholder Loan – S. Ridder` when the statement is imported.
- Open vendor invoices. Those are `PurchaseInvoice` records when confirmed.
- Whether founder health insurance is a company expense. Booked as `Insurance`; the accountant decides.
- Prior-year tax filings.

## 9. Tests

Synthetic data only. `server/tests/l1-journal-import.test.ts`:

- CSV parse and key derivation: identical rows get distinct keys; row order among different rows does not change keys; bad date, bad amount, unknown header, and unbalanced input are rejected with the row number.
- `importJournalRows` against the in-process test engine posts each row as a submitted `JournalEntry`, a second run replays with zero new entries, and the trial balance moves by the file totals.
- A row dated before the fiscal year start posts.
