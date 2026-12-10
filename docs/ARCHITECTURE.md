# Accounting foundation

```text
Tabler browser ───── HTTP operations ─┐
                                     ├─ Accounting service ─ Frappe Books ─ SQLite
Agent clients ────── MCP tools ───────┘

Future financial gateways / ActionEngine / email intake
              └──── typed accounting operations (no direct database access)
```

## Source boundaries

- `fyo/`, `models/`, `schemas/`, `backend/`, `reports/`, `fixtures/`, `utils/`: inherited Books implementation.
- `server/engine/bridge.ts`: direct Node database/auth adapter and headless engine entry.
- `server/engine/setup.ts`: ported company setup which reuses the open database. It cannot delete/recreate an existing company file.
- `server/engine/service.ts`: sole ledger owner; application authorization, allowlisted document lifecycle, transaction queue, receipts, versions, period locks and read projections.
- `server/contracts.ts`: typed operation inputs, actors and shared capability declarations.
- `server/application.ts` and `server/mcp.ts`: HTTP/MCP adapters. No accounting calculations or database access.
- `server/auth.ts`: local identity provisioning, hashed bearer keys, short-lived browser sessions and request attribution.
- `web/`: Tabler, the established Taikun assets, and rendering/event code. No accounting engine or Vue UI ships to the browser.

The inherited Vue reactivity helpers remain a Node dependency of Fyo/Doc. This is not a second frontend. The bundle gate rejects Vue screen files, Electron main modules and component implementations. Desktop export/dialog entry points fail explicitly; the server reads report output directly.

## SQLite and transactions

One process owns the company file and its in-memory Fyo state. A process lock rejects a second engine owner. WAL, busy timeout, foreign keys and FULL synchronous mode are enabled. All requests share a serial queue, including reads, so readers cannot observe half-posted state or another actor's in-flight document object.

A write switches the database adapter to one Knex transaction for the entire Books lifecycle, related documents, ledger entries, audit row and request receipt. Success commits all of them. Failure rolls back all of them. After each write attempt the document cache is rebuilt from committed state. The receipt key is scoped to the authenticated actor and bound to a canonical request hash. Retrying returns the same receipt; changing a request under that key returns a conflict.

Document versions hash the authoritative stored fields. Update, submit and cancel require the version returned by the read/create operation. Clients cannot set attribution, lifecycle flags, computed fields or arbitrary child metadata. The raw ledger is read-only through the public contract.

Account structure cannot change once that account has ledger entries. Closed-period checks apply to document dates for new records, edits, posting and reversals. Period closing is an administrator action and rejects unresolved drafts. Reopening is not offered in this release.

## Authentication and authority

A process is scoped to one company. A client cannot pass an alternate company ID. Owner credentials are created locally with private file permissions. Only SHA-256 token hashes are stored in the authentication registry. A browser exchanges its key for an HttpOnly, SameSite=Strict, eight-hour in-memory session. Secure cookies are enabled for HTTPS. Credentials are rechecked per request, including sessions. Host and Origin are checked and login attempts are rate-limited.

Readers can inspect data. Bookkeepers can create/edit drafts and post accounting entries. Administrators can also configure the company, cancel posted documents and close periods. No role can send email or execute a bank payment because these effects are not implemented.

## Connector boundary to implement next

A source adapter will retain provider/account identity, external transaction ID, source revision, posted/pending state, dates, currency, amount and source-document evidence. Normalization and deduplication must happen before a proposed accounting command. Statements and feeds must converge without double counting. Cursor checkpoints must advance only after durable intake. The ActionEngine gateway will own external credentials and execution receipts; the accounting service owns posting and matching outcomes. There is no live ActionEngine call in the foundation.

## Operational limits

This is one company and one active process, not a horizontally scaled service. The generic record editor is a foundation UI; specialized invoice/bill screens and attachments remain follow-up work. Original reports use the upstream implementation and numeric conventions. Cash flow, aged AR/AP, bank reconciliation and US 1099 filing are separate work. Users and roles are currently provisioned by a local administrative command, not an identity-provider integration.

## Inbound documents

A mailbox adapter reads without setting the Seen flag. Its company-scoped UID checkpoint, original email bytes, processing job, and acknowledgement record commit together. Acknowledgements run after that commit. Mail already marked read can still be captured. A lease state survives a restart, and failed extraction retains the original for review and retry. Two workers perform attachment and model work outside the ledger queue. Only job claims, reviewed draft changes, evidence links and ledger mutations take the serialized SQLite path.

Each deployed company has its own process, origin, instance marker, ledger, authentication registry, evidence and mailbox settings. Company identity comes from server configuration and is also bound to the ledger and credentials. An authenticated tenant cannot pass a different company identifier to a Books operation. A shared multi-tenant process is unnecessary for this deployment model.

## Inference gateway

The customer package starts a private, per-instance LiteLLM proxy when AI extraction is enabled. The proxy holds the provider key and exposes the named receipt model to the Books process. Books writes proposals through the existing intake queue and the accounting service retains approval authority. The Taikun Lightsail host currently uses an operator-managed OpenAI-compatible route. Each Books instance keeps its own call records. Receipt contents are sent only on the extraction path. The [shared gateway design](specs/2026-12-10-shared-model-gateway.md) scopes a remote LiteLLM service and Act monitoring. See the [host runbook](HOSTING.md) and the [customer instance runbook](CUSTOMER-INSTANCE.md).

The administrator’s **Workspace → Model Usage** view uses the read-only model.usage operation. Books records each completed gateway attempt under an intake run and groups classified responses by receipt or bill extraction. Calls with HTTP errors, timeouts, or invalid responses remain under Document extraction. The view uses LiteLLM’s response cost and the provider’s token count. Missing gateway prices, including historical estimates created before the gateway, do not contribute to the cost total. Connection tests do not enter document workflow totals.

## Plaid bank feeds

The configured Plaid Item and bank account are bound to one Books Bank account. On Lightsail the operator supplies the connection through an encrypted systemd credential named `books-plaid.json`. The credential is outside the Books release, ledger, and operation receipts. The adapter retrieves posted USD transactions and keeps only the data needed for review. The manual command and four-hour service schedule share the same cursor. Review lines, changes, cursor, and the sync receipt commit in one SQLite transaction. Searching for already synced changes does not request a fresh bank extraction.

Plaid lines enter For Review. A statement row that overlaps the feed by date and amount is held for an administrator to check. A later Plaid change or removal flags a linked transaction for review. It cannot rewrite a previously posted accounting entry. The feed has no payment execution operation.
