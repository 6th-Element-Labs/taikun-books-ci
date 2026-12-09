# Source lineage

- Upstream: https://github.com/frappe/books
- Source commit: `a79a1e3b03f424805ad094e2fd8731d04f84d36f`
- Package version: `0.37.0`
- License: AGPL-3.0-only, preserved in `LICENSE`.

The original source tree is retained in the private canonical repository. The canonical repository starts from a standalone snapshot; the upstream commit above and local upstream refs preserve source lineage without importing truncated Git history. The Electron renderer/main sources are retained for lineage; they are not the runtime or browser frontend. Upstream package/TypeScript configuration and workflows are preserved under `docs/upstream-*`.

## Fork changes

- Replaced the package entry/build/test scripts with a Node-only runtime and local Tabler browser assets.
- Added the direct DatabaseManager/Fyo server adapter, accounting application boundary, HTTP API and MCP adapter.
- Ported `src/setup/setupInstance.ts` to `server/engine/setup.ts`. Removed destructive create-database setup behavior and desktop print-template initialization; kept the original chart/default creation logic.
- Resolved desktop UI/export entrypoints to explicit unavailable adapters in the Node build. These operations are never exposed as MCP tools.
- Kept inherited ledger, invoice, payment, journal, schema and report business logic. Keep future patches narrow and documented here.
- Corrected Trial Balance date buckets: opening includes activity before `fromDate`, the period includes both supplied dates, and closing includes all activity through `toDate`. Future activity is excluded from the query and account tree. Debit and credit columns retain the inherited cumulative totals convention; their difference is the account balance.
- Project report Check filters as booleans at the accounting-service response boundary so HTTP/MCP report results can be reused for CSV export without weakening strict request validation.
- Replaced the default chart with a United States small-business tree (`fixtures/verified/us.json`). Removed unused country COA fixtures. Party default accounts resolve by Receivable/Payable type, not Debtors/Creditors. Year-end close is specified and not yet implemented.
- Added self-service password reset. A visitor requests a one-hour link by email and sets a new password from that link. Outbound mail uses SMTP (`BOOKS_SMTP_*`, or the existing IMAP credentials when those are unset).

## Assets

The Taikun Tabler token/polish CSS, brand mark, favicon, Tabler assets and Inter font were copied from the existing Taikun Pulse static assets. No application data or credentials were copied. Library headers retain upstream licensing notices. Tabler is MIT licensed; Inter is SIL Open Font License. Source attribution is included under `web/vendor/licenses/`.

The Books workspace uses the Tabler Core 1.8.1 CSS, theme CSS, and JS bundles used by Fleet's operator shell. The unmodified bundles under `web/vendor/tabler-1.8.1/` come from [`@tabler/core@1.8.1`](https://registry.npmjs.org/@tabler/core/-/core-1.8.1.tgz). Books stores appearance choices separately in the browser.

## Planning spreadsheet dependencies

Planning embeds the Apache-2.0 Univer Sheets Core preset and uses the same open-source formula engine in its server worker. Excel uploads use ExcelJS (MIT) and yauzl (MIT). The application builds the editor from the versions in the lockfile, and esbuild emits third-party browser legal comments next to the bundle.

- Added optional payment due dates to the Sales Invoice and Purchase Invoice schemas. Books' service projects aging from live control-account ledger entries and payment allocations. Existing invoices use their invoice date when no due date is stored.
- Payment cancellation bypasses draft amount checks while restoring the invoice balance. The service blocks the invoice from cascading a cancellation to posted payments.

- Added a vendor invoice number to Purchase Invoice. Approved forwarded bills use the existing Purchase Invoice and Payment ledger lifecycle.
