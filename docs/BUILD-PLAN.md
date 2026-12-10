# Build sequence

Build the product in layers. Do not change the accounting core or make an individual workflow the architecture.

| Layer                   | Deliverable                                                                                          | Current state                            |
| ----------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Source and delivery     | Pinned Books source, private canonical repo, public CI, repeatable Node build                        | Implemented                              |
| Engine ownership        | Node adapter, SQLite lifecycle, one writer, atomic lifecycle commands                                | Implemented                              |
| Authority               | Actor identity, roles, durable idempotency, audit receipts, version checks, date locks               | Implemented                              |
| Interfaces              | Shared HTTP/MCP operations and thin Tabler workspace                                                 | Implemented                              |
| Accounting breadth      | Existing records and four inherited reports                                                          | Exposed through the foundation editor    |
| Operational foundation  | Health/readiness, local backups and offline restore                                                  | Deployed 2026-09-14                      |
| Engine increment E1–E8  | Contract, recovery, credentials, reports, backup, and handoff evidence                               | Deployed 2026-09-14                      |
| Banking                 | QuickBooks Bank Feed and Reconcile: import, Match / Add / Exclude, statement reconcile               | Deployed 2026-09-14                      |
| Documents and email     | Evidence store, attachments, inbound mailbox, extraction and company routing                         | Deployed 2026-09-15; books@ intake live |
| Financial connectors    | Plaid Transactions with automatic and manual sync to Banking For Review                              | Available when a company has a Plaid credential     |
| Agent execution         | Persistent jobs, rules, approvals, exceptions, recovery and receipts                                 | Pending                                  |
| US chart                | United States small-business chart; unused country fixtures removed                                  | Deployed 2026-09-14                      |
| Year-end close          | Post income/expense into Retained Earnings, then lock the year                                       | Deployed 2026-09-14                      |
| Reporting and migration | Cash flow, aged AR/AP, opening balances, current-system migration, US tax outputs                    | Opening trial balance and AR/AP aging implemented. Historical cutover, cash flow and tax outputs pending. |
| Product completion      | Focused document screens, accountant operation, complete-month acceptance and production deployment  | Pending                                  |
| Users and logins        | Named users, password login, Total-style create-user CRUD, multi-group access, invitations, and per-user agent tokens | Implemented 2026-09-17 (U2 groups + create) |
| Receipts, forecasting, reports | Per-user receipt intake with LLM extraction and a bookkeeper queue; driver-based forecasting and scenarios; QBO-parity reports and charts | Scoped 2026-09-16, order R → F → P after U |

Foundation acceptance uses engine and service invariants plus browser operation. Later bookkeeping acceptance needs real source completeness, reconciliation, financial report validation and user-defined authority; a passing CI run does not replace those checks.

Planning follows [scope section 4](superpowers/specs/2026-09-16-taikun-books-next-layers-scope.md#4-f--forecasting-and-scenario-planning). Build the ledger-backed actuals, variance drill-down, and monthly roll-forward first. Then complete reusable workbook drivers, versioned scenario approval and AI review, and the statement and board exports from the same model.

Forward one vendor invoice per message to the Receipts inbox. A bookkeeper or administrator confirms payment status, supplier, invoice number, issue date, due date, USD total, and expense category before approving an unpaid bill. Approval posts a Purchase Invoice with its source attachments. Use Accounts Payable aging to find outstanding bills and record or match payments through Books.

The receipt queue shows processing exceptions, original documents, and review metrics. Match a bank withdrawal directly to an open bill to record the allocated payment and statement match together. A later document with the same supplier and invoice number can be attached to the existing bill. Administrators can set a per-supplier expense category and maximum for human batch approval. The rules exclude entries with discrepancies.

Customer rollout order and acceptance are in the [customer release checklist](CUSTOMER-INSTANCE.md#customer-release-checklist). The guided install bundles a private LiteLLM gateway for OpenAI document extraction.

[Shared LiteLLM gateway](specs/2026-12-10-shared-model-gateway.md) is scoped for a future release. It starts with one low-cost Books instance and uses Act to verify per-workflow calls, cost, failures and host health before onboarding more companies.
