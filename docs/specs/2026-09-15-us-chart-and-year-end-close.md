# Taikun Books — US chart and year-end close

**Date:** 2026-09-15  
**Status:** Approved design for the US accounting gap. Chart and unused-country removal are in this increment. Year-end close is specified here and is a separate implementation package.  
**Depends on:** `docs/specs/2026-09-14-taikun-books-engine-service-design.md`  
**Does not replace:** engine hardening packages E1–E8. E6 stays: independent expected postings, not “the engine agrees with itself.”

## 1. Purpose

Taikun books are a United States, USD company. The inherited Frappe Books engine is country-neutral. The default chart is not. It uses ERP/India names (Application of Funds, Debtors, Creditors, Earnest Money). There is no shipped `us.json` in Frappe Books or in ERPNext verified charts.

This document fixes that gap for Taikun. It does not claim GAAP certification. It makes the chart and year-end path honest for a US small-business set of books.

QBO export stays out of this increment.

## 2. What is already true

- `company.configure` already forces `country: United States` and `currency: USD`.
- `countryInfo.json` already has United States: `us`, USD, `$`, `MM-dd-yyyy`.
- India GST Party/Address models load only when `countryCode === 'in'`. They do not run for US.
- `createRegionalRecords` runs only for India. After this increment it is a no-op.
- Admitted reports remain General Ledger, Trial Balance, Profit and Loss, Balance Sheet.

## 3. Product chart — United States small business

Configure uses exactly this name: `United States - Chart of Accounts`.

The fixture is `fixtures/verified/us.json`. The in-code fallback `getStandardCOA()` uses the same tree so a missing name cannot restore Debtors/Creditors.

Account names are unique. Engine `accountType` values stay on the leaves that posting and defaults need. Do not add account numbers in this increment: `createCOA` would append them to the stored name and break callers that use `Capital Stock`.

### 3.1 Required engine types

| Leaf name | `accountType` | Why it must exist |
| --- | --- | --- |
| Accounts Receivable | Receivable | Invoice control account; Party customer default |
| Accounts Payable | Payable | Bill control account; Party supplier default |
| Bank Accounts | Bank, group | Parent for the bank label from `company.configure` (SVB or test bank) |
| Petty Cash | Cash | Cash on hand |
| Temporary Opening | Temporary | Opening-balance journal target (later) |
| Inventory Asset | Stock | Inventory settings default if inventory is used |
| Stock Received But Not Billed | Stock Received But Not Billed | Inventory settings default |
| Cost of Goods Sold | Cost of Goods Sold | Inventory / COGS |
| Stock Adjustment | Stock Adjustment | Inventory settings |
| Expenses Included In Valuation | Expenses Included In Valuation | Inventory settings |
| Computers and Equipment | Fixed Asset | Optional asset posting |
| Accumulated Depreciation | Accumulated Depreciation | Contra-asset |
| Depreciation | Depreciation | Expense |
| Sales Tax Payable | Tax | Simple US output tax bucket |
| Capital Stock | Equity | Foundation journals; paid-in capital |
| Owner Draws | Equity | Owner distributions (not an expense) |
| Dividends Paid | Equity | If the entity pays dividends |
| Opening Balance Equity | Equity | Opening-balance offset |
| Retained Earnings | Equity | Year-end close target |
| Discounts | Income Account | Setup writes `discountAccount` here |
| Round Off | Round Off | Invoice rounding |
| Write Off | (none) | Setup writes `writeOffAccount` here |

### 3.2 Tree

Root types are Asset, Liability, Equity, Income, Expense. No “Application of Funds” or “Source of Funds.”

```text
Assets
  Current Assets
    Petty Cash                          Cash
    Bank Accounts                       Bank, group
    Accounts Receivable                 Receivable
    Prepaid Expenses
    Inventory
      Inventory Asset                   Stock
    Other Current Assets
    Temporary Opening                   Temporary
  Fixed Assets
    Computers and Equipment             Fixed Asset
    Furniture and Fixtures              Fixed Asset
    Accumulated Depreciation            Accumulated Depreciation
Liabilities
  Current Liabilities
    Accounts Payable                    Payable
    Credit Cards                        group
    Sales Tax Payable                   Tax
    Payroll Liabilities
    Accrued Expenses
    Stock Received But Not Billed       Stock Received But Not Billed
  Long-term Liabilities
    Notes Payable
Equity
  Capital Stock                         Equity
  Owner Draws                           Equity
  Dividends Paid                        Equity
  Opening Balance Equity                Equity
  Retained Earnings                     Equity
Income
  Service Revenue
  Product Sales
  Other Income                          group
    Interest Income
    Discounts                           Income Account
Expenses
  Cost of Sales
    Cost of Goods Sold                  Cost of Goods Sold
    Stock Adjustment                    Stock Adjustment
    Expenses Included In Valuation      Expenses Included In Valuation
  Operating Expenses
    Bank Fees
    Cloud and Software
    Contractors
    Depreciation                        Depreciation
    Insurance
    Legal and Professional
    Meals and Entertainment
    Office Expenses
    Rent
    Travel
    Utilities
    Payroll Expense
    Write Off
    Round Off                           Round Off
    Exchange Gain/Loss
```

`company.configure` still creates a leaf bank account named from `bankName` under `Bank Accounts`. For Taikun that name is the SVB (or later bank) label. Tests use `Test Bank`.

### 3.3 Defaults after create

| Setting | Account |
| --- | --- |
| `writeOffAccount` | Write Off |
| `roundOffAccount` | Round Off |
| `discountAccount` | Discounts, parent Other Income |
| Party Customer `defaultAccount` | first non-group Receivable (Accounts Receivable) |
| Party Supplier `defaultAccount` | first non-group Payable (Accounts Payable) |

Party defaults resolve by `accountType`, not by the strings Debtors or Creditors.

### 3.4 What this is not

- Not a numbered AICPA/QBO export chart.
- Not multi-state sales tax, Avalara, or TaxJar.
- Not a 1099 chart. Contractor expense can use Contractors; filing is workstream 4 later.
- Not payroll accounting beyond a Payroll Expense and Payroll Liabilities pair.
- Not proof that the Balance Sheet is a year-end GAAP statement. That needs §4.

## 4. Year-end close — specified, not in this code change

`period.close` remains a date lock only. It does not move profit into equity. Until year-end close exists, do not call the Balance Sheet a GAAP year-end statement. During an open year the Balance Sheet omits current-year net income from equity. That is an inherited report limit.

### 4.1 New admin operation (later package YE1)

`period.year_end`

| Field | Rule |
| --- | --- |
| `yearEnd` | `YYYY-MM-DD`. Must equal `AccountingSettings.fiscalYearEnd` for the year being closed |
| `reason` | 3–500 characters |
| `idempotencyKey` | Required, same rules as other writes |

Admin only. Bookkeeper and reader are refused.

### 4.2 Preconditions

- Company is configured.
- No unresolved draft of an admitted submittable schema with `date <= yearEnd`.
- No successful year-end receipt already stored for that `yearEnd` (replay returns the first result).
- `Retained Earnings` exists and is Equity.

### 4.3 Posting

In the same company transaction as today’s writes:

1. Read committed, non-reverted ledger rows with `date <= yearEnd`.
2. For each Income leaf, net credit balance → debit that account (zero it).
3. For each Expense leaf, net debit balance → credit that account (zero it).
4. Net income (income − expense) credits Retained Earnings. A loss debits Retained Earnings.
5. Skip zero-balance accounts. The journal must still balance.
6. Create and submit a Journal Entry dated `yearEnd`, `entryType` `Journal Entry`, `referenceNumber` `YEAR-END-<year>`, `userRemark` = reason.
7. Insert a service row `TBYearEnd { yearEnd, journalName, actor, created }` so reports can exclude this journal from P&L.
8. Insert `TBPeriodLock` through `yearEnd` if that date is not already locked.

Do not add a new Journal Entry type in the inherited schema in YE1. The service table is the mark.

### 4.4 Report rules after close

| Report | Closing journal |
| --- | --- |
| Profit and Loss | Exclude journals named in `TBYearEnd`. The year’s P&L still shows operating profit. |
| Balance Sheet | Include everything. Equity shows Retained Earnings; income and expense nets are zero after the close date. |
| Trial Balance after `yearEnd` | Post-closing: income and expense zero, Retained Earnings updated. |
| General Ledger | Include the closing journal. |

Independent fixtures (E6) for YE1 must state expected income, expense, net income, and post-close Retained Earnings. Matching the engine to itself is not acceptance.

### 4.5 Corrections

- No unlock in this program increment.
- A wrong year-end is cancelled as an admin journal cancel with reason, then a new year-end with a new key. Cancellation reverses the ledger and must clear or mark the `TBYearEnd` row in the same transaction. Specify the exact cancel path in YE1 if inherited cancel does not know about `TBYearEnd`.
- Do not post a second close for the same `yearEnd`.

## 5. Remove unused country material

Taikun does not ship other countries.

**Delete from product fixtures (this increment):**  
`fixtures/verified/{ae,ca,ch,fr,gt,hu,id,in,mx,ni,nl,sg}.json`

**Keep:** `fixtures/verified/us.json`, `fixtures/verified/standardCOA.json` (same US tree), `fixtures/countryInfo.json` (locale and currency metadata, including United States).

`getCOAList()` exposes only `United States - Chart of Accounts`.

`createRegionalRecords` becomes a no-op. Do not create India GST masters.

**Leave in source for now (unadmitted, not loaded for US):** India GST report classes, `schemas/regional/in`, `models/regionalModels/in`. Do not add them to the public contract. A later cleanup package may delete them after the build graph proves no runtime import.

**Do not delete:** `countryInfo.json` country rows. Setup still reads the United States block.

## 6. Existing books

`company.configure` is one-time. A file that already has the Standard/India-named chart is not rewritten by this change. Live Taikun data, if any, needs a named migration task: map old names to §3, or rebuild from a backup if the file has no real postings. Do not auto-rename accounts that have ledger rows.

## 7. Tests

- After configure, admitted Account names include Accounts Receivable, Accounts Payable, Retained Earnings, Capital Stock, Bank Accounts. They do not include Debtors or Creditors.
- Creating a Customer sets `defaultAccount` to Accounts Receivable. A Supplier sets Accounts Payable.
- Inherited Node tests that build a company use the US chart and the US receivable/payable names.
- E6 (later) adds independent posting fixtures on this chart. Year-end tests wait for YE1.

## 8. Implementation split

| ID | This increment | Later |
| --- | --- | --- |
| US1 | US fixture, list, configure, Party type lookup, delete unused COA files, update inherited test company | — |
| YE1 | — | `period.year_end`, `TBYearEnd`, P&L exclusion, independent close fixtures |
| US2 | — | Live-file rename or rebuild if a configured Standard chart already exists |

QBO export, cash flow, aged AR/AP, 1099, and W-9 stay in later workstreams.
