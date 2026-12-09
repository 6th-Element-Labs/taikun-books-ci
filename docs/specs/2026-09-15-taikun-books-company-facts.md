# Taikun Books — company facts (first books)

**Date:** 2026-09-15
**Status:** Locked product facts for Taikun’s own US/USD books. Implementation of live opening balances is a later named task.
**Depends on:** engine spec, US chart spec, banking spec.

These facts replace the open “confirm later” rows for fiscal year, opening balances, and owner-funded treatment. They do not deploy the live host and they do not import a real SVB file.

## 1. Legal and bank

- One company: Taikun, United States, USD.
- There is no prior bookkeeping system to migrate.
- The live company bank label is SVB (Silicon Valley Bank). Tests keep using `Test Bank`.
- There are no corporate cards in this increment.

## 2. Fiscal year

Taikun’s first books use a **calendar year**.

- `fiscalYearStart`: `2026-01-01`
- `fiscalYearEnd`: `2026-12-31`

`company.configure` still stores the dates the actor sends. For Taikun’s own file, send these dates. YE1 closes through `2026-12-31`.

## 3. Opening balances

Start at **zero**.

- Do not infer a bank or equity balance from the company name or from an unimported SVB statement.
- `Opening Balance Equity` exists on the chart and stays at zero until a later named opening-balance task.
- That later task posts one submitted `JournalEntry` dated `2026-01-01`: debit each real opening asset (including the SVB Bank leaf), credit `Opening Balance Equity`. Amounts come from a reviewed source document, not from this spec.
- Until that task runs, Bank Feed Add and Reconcile treat beginning bank as `0.00` plus cleared statement movement.

## 4. Owner-funded treatment (option F)

| Case | Action |
| --- | --- |
| Not a company event on the company statement | **Exclude.** Reason required. No P&L. No equity. |
| Company bank paid a personal cost | **Add** → debit `Owner Draws`, credit the bank. |
| Owner deposited personal funds into the company bank | **Add** → debit the bank, credit `Owner Contributions`. |
| Owner paid a company cost from a personal account | **`bank.add` `funding: 'owner'`** → debit the expense (or other category), credit `Owner Contributions`. No `TBBankLine`. |

Recording these journals is not a bank payment and not a reimbursement transfer until a later statement line is Matched or Added.

The Bank page Exclude button is the “not company” path. Add with `Owner Draws` or `Owner Contributions` is the statement equity path. The Bank page form **Owner-paid company cost** is the personal-account path (`bank.add` `funding: 'owner'`).

## 5. What stays later

- Live SVB balances and the opening-balance journal amounts.
- Invoice-level Payment application (`PaymentFor`).
- Live bank API.
- Deployment of these facts onto `books.taikunai.com`.
