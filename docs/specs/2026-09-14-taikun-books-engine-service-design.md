# Taikun Books — Engine Service — Design and execution contract

**Revision:** 2 — 2026-09-14  
**Status:** Reviewed design baseline for the next engine-hardening increment; ready for task assignment. This review does not dispatch implementation.  
**Design owner:** Steve, with architecture, brainstorming and scope decisions in the current design conversation.  
**Implementation:** Separate agents execute bounded work packages after assignment. They do not change product scope or deployment authority.  
**Canonical location:** `taikun-books/docs/specs/2026-09-14-taikun-books-engine-service-design.md`. The supplied ActionEngine document is a synchronized review copy. Future revisions belong in the Books repository; do not maintain two independent specifications.

## 1. Purpose and authority

Build agent-operated accounting for Taikun in the United States. Agents perform routine bookkeeping through MCP/API. Humans have full web access to inspect and operate the books through a thin Tabler client.

The chosen core is Frappe Books, running on Node with SQLite. This is settled. The current increment strengthens the existing foundation; it does not recreate the repository, replace its frameworks or begin with a single demonstration workflow.

This document defines the intended result. The current code and live service establish what already exists, not proof that every target requirement below is implemented. Items labeled **target** need implementation and acceptance evidence. An assigned implementation task authorizes only its stated code changes and isolated validation; it does not authorize company setup, financial imports, payments, outbound messages or a production release.

### Confirmed scope

- Taikun only for the first release, United States; the foundation currently uses USD as the company currency.
- Frappe Books engine, Node/TypeScript, SQLite and a Tabler thin client.
- HTTP and MCP call the same accounting service and enforce the same rules.
- Third-party financial gateways can supply bank/card data. ActionEngine's connector service supplies custom connections.
- Email and documents are future intake channels. Agent operation is a product requirement from the start.
- Private canonical source and a separate public verification-only CI repository.
- A dedicated small AWS VM at `books.taikunai.com` already exists.

### Business context supplied by the original document

The original spec states that there is no existing bookkeeping system, that SVB is the only bank, that some company expenses were paid personally, and that there are no corporate cards. Retain these as supplied planning assumptions, not live-verified financial facts. Before a migration or opening-balance task, confirm the legal entity, bank/account inventory, start date, fiscal year, opening balances and treatment of owner-funded expenses. This does not block engine work.

“Full autonomy” means routine bookkeeping can run without approval for each entry under configured authority. It is not blanket permission to send invoices, chase customers, move money, file returns, change payees, unlock periods or grant credentials. Those effects need their own design and explicit authority. Recording a payment is distinct from executing a bank payment.

## 2. Verified starting point — do not rebuild it

Reviewed source: `dab65630b4699704a15022c1a6dce7058a638f15` in the local Books checkout. The live `/healthz` read during this review reports application revision `38d354fb6b4c8f7b102f9adda617f40760892192`; `/readyz` reports ready. These are different revisions: later canonical changes include deployment fixes and documentation. Do not describe the whole current source tree as deployed.

| Area                      | Existing foundation                                                                                | Next work                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Repository                | Private `6th-Element-Labs/taikun-books`; public `6th-Element-Labs/taikun-books-ci`                 | Preserve topology and source provenance                              |
| Engine                    | Direct Node `Fyo` + `DatabaseManager` adapter                                                      | Harden startup, lifecycle and crash recovery                         |
| Storage                   | One `taikun.sqlite`, WAL, one owner lock, serialized requests                                      | Versioned service migrations, bounded queue and recovery tests       |
| Transactions              | Books lifecycle, related rows, audit and success receipt share a Knex transaction                  | Prove real process-crash boundaries and post-commit recovery         |
| Interfaces                | Express HTTP operations and SDK Streamable HTTP MCP                                                | Preserve contracts; strengthen metadata and errors                   |
| Browser                   | Working Tabler setup, generic records, reports, activity and settings                              | Preserve it; make required contract adaptations in the same change   |
| Identity                  | Named human/agent principals in private `auth.json`, hashed keys, browser sessions                 | Safe provisioning, rotation/expiry and queued-request revocation     |
| Governance                | Idempotency on every exposed accounting write, version checks, date locks, admin-only cancellation | Structured receipt keys, cancellation reasons, fuller audit evidence |
| Reports                   | General Ledger, Trial Balance, Profit and Loss, Balance Sheet, CSV export                          | Independent reconciliation and strict filter validation              |
| Hosting                   | 512 MB Lightsail, Node 22, systemd, Caddy, HTTPS, daily local backups                              | Migration/restore/deployment recovery acceptance                     |
| Banking, email and agents | Connection status placeholders; no live integrations or jobs                                       | Separate specifications                                              |

Prior acceptance recorded nine foundation tests, 489 inherited assertions, browser checks and isolated tests on the VM. Treat these as baseline evidence, not a complete accounting, crash-safety, tax or capacity certification. Reproduce relevant checks on each assigned source revision.

### Source map

Paths below are relative to the Books repository:

| Path                                                             | Responsibility                                                               |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `server/engine/bridge.ts`                                        | Headless construction and direct database adapter                            |
| `server/engine/setup.ts`                                         | Ported setup using the already-open database                                 |
| `server/engine/service.ts`                                       | Accounting operations, queue, transactions, policy, receipts and projections |
| `server/contracts.ts`                                            | Typed operation inputs, actors and capability declarations                   |
| `server/application.ts`                                          | HTTP, browser sessions, host/origin handling and health endpoints            |
| `server/mcp.ts`                                                  | MCP transport and tool registration                                          |
| `server/auth.ts`                                                 | Principal registry, key provisioning and sessions                            |
| `scripts/taikun/build*.mjs`                                      | Headless build and dependency guard                                          |
| `scripts/taikun/upstream-tests.mjs`                              | Actual inherited Node test selection                                         |
| `server/tests/foundation.test.ts`                                | Current service/transport acceptance                                         |
| `scripts/taikun/{backup,restore,package-release}.mjs`, `deploy/` | Recovery and hosting                                                         |
| `fyo/`, `models/`, `schemas/`, `backend/`, `reports/`            | Inherited accounting code                                                    |

## 3. Program boundaries

| Workstream                 | Scope                                                                                                                               | Dependency                                                           |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 1 — Engine service         | This hardening increment; existing foundation remains usable                                                                        | Existing Books code                                                  |
| 2 — Human workspace        | Specialized accounting screens, complete editing/reporting experience                                                               | Stable engine contracts; base Tabler client already exists           |
| 3 — Banking and connectors | Bank transactions, statement/transaction import, matching, reconciliation, gateway and ActionEngine adapters, owner-funded expenses | Engine contracts and a confirmed source/account inventory            |
| 4 — US accounting outputs  | US chart is specified and implemented in `docs/specs/2026-09-15-us-chart-and-year-end-close.md`. Year-end close, W-9, 1099 and accountant exports remain separate. | US chart increment; YE1 for year-end close |
| 5 — Documents and email    | Evidence store, inbound email, extraction, attachments and provenance                                                               | Engine references; can capture documents before bank matching exists |
| 6 — Agent execution        | Durable jobs, runbooks, policies, exceptions, retries and result receipts                                                           | Engine, relevant intake/connectors and agreed authority              |

These are responsibility boundaries, not an instruction to create six services or six repositories. New deployable services require an explicit ownership/contract decision here. Banking and US-output design can proceed separately, but do not start parallel code writers against shared contracts until ownership is assigned.

**Out of this increment:** multi-company hosting, commercial tenant isolation, a `control.db` registry, Docker migration, Fastify migration, PostgreSQL, a new frontend, period reopening, draft deletion, unrestricted query tools, new financial connectors, LLM extraction, agent scheduling and external financial effects.

## 4. Fixed architecture

```text
Tabler browser ── Express HTTP ─┐
                               ├── Accounting service ── Frappe Books ── SQLite
Agent clients ── SDK MCP ───────┘

Future gateway / ActionEngine / email services
                   └── typed accounting commands, never direct database writes
```

- Node 22 LTS and TypeScript remain. Keep the existing esbuild runtime build. Existing typechecking covers the new transport/contract modules, not the entire inherited engine; improving the typed boundary is a bounded task, not a claim that all engine code is already strict-typechecked.
- Keep Express. Do not change HTTP framework or public routes as cleanup.
- One process owns one Taikun database. Do not add multiple companies, lazy runtime eviction or a second accounting writer.
- HTTP and MCP are thin adapters. Shared services own capability checks, input semantics, accounting policy, results and error classification. No HTTP loopback is needed between these in-process adapters.
- Keep the existing Tabler frontend, Taikun assets, token CSS and Inter. No accounting calculations or policy decisions move into browser code.
- No raw SQL, `DatabaseManager.call`, arbitrary Doc methods or engine object references are exposed publicly.
- A model in the upstream schema map is not automatically an admitted public capability. Use an explicit accounting capability registry for reads, writes, reports, fields and lifecycle verbs.

### 4.1 Upstream and desktop boundaries

The pinned upstream source is `frappe/books` commit `a79a1e3b03f424805ad094e2fd8731d04f84d36f`, carrying package version `0.37.0`. Canonical history starts from a standalone snapshot, with the upstream pin recorded. Do not recreate full history or blindly merge moving `upstream/master`; select and review upstream fixes against the pin and keep a port/change log.

Retain original directories for lineage until their runtime dependencies have been extracted and verified. In particular, do not delete all of `src/`: setup, initialization and document helpers are still referenced. The inherited `vue` dependency supplies Node-side `Fyo`/`Doc` reactivity. “No Vue screens or Electron runtime” is required; “zero Vue package” is not an acceptance criterion.

Use the built dependency graph to reject Electron main modules, `.vue` screens and browser component implementations. A blanket source grep or `tsconfig.exclude` does not prove runtime isolation. Type-only references and reviewed pure helpers are different from executable desktop code.

Required platform behavior:

- Setup must never call a destructive create-database path against an existing company file.
- No `window`, `document`, `navigator` or IPC operation may execute in admitted server operations or startup/error paths.
- Export operations return data through the service; they do not open file dialogs.
- ERPNext sync, POS and other unadmitted features must not execute side effects. If invoked through an internal unsupported operation, return an explicit unsupported error. Do not report a successful no-op sync.
- Retaining an unused upstream table grants no read/write access to it, especially where it may hold integration credentials.

## 5. Runtime, transactions and recovery

### 5.1 Ownership and queue

Retain the current owner-lock mechanism and real-path resolution. Do not replace it with a PID-only file: PID reuse, stale state and crashed writers need tested handling. A second owner of the same file must be refused. Every partial startup failure must close opened connections and release only its own lock.

All company reads and writes use the same FIFO queue. A read cannot observe half-written state or run against another principal's active cache. Do not bypass the queue with an independent read connection in this increment.

**Target:** bound the queue to 32 waiting jobs plus one active job. Reject further admission with 503 `queue_full` and a retry hint. Preserve the 1 MiB HTTP body limit, 200-row document page limit and 200-child-row write limit. Do not silently truncate writes. Shutdown stops admission, drains accepted work within the existing service stop window, and closes the owner; an interrupted transaction is recovered through SQLite, not a best-effort partial commit.

### 5.2 One connection, one transaction

Retain the existing Knex transaction approach. Every engine database operation during a mutation must use that transaction's connection, including numbering, parent/child records, ledger entries, related document updates, audit and receipt writes. Do not issue raw `BEGIN IMMEDIATE` on a different connection while the ORM continues on its pool.

For an admitted write:

1. Resolve current authority at execution time; validate the typed command and locate any durable replay.
2. Inside the transaction, load committed records and enforce versions, effective dates and lifecycle state.
3. Run the original Books lifecycle. Run relevant date checks after defaults/formulas have resolved too.
4. Build a serializable result; write the committed audit entry and receipt in the same transaction.
5. Commit, then return that durable result. A failed transaction has no success receipt.
6. Clear principal context on every exit. Rebuild/invalidate document and single-record caches after writes and rollbacks before another job can use them.

**SQLite is authoritative. The document cache is disposable.** Cached values must not survive a rollback as committed state. Read paths may populate memory but must not persist accounting changes; prove this for report and schema/default generation paths.

If cache recovery fails after a successful commit, preserve the committed receipt and mark the runtime unready. Return the committed result where possible. Never say “rolled back” or “no receipt was issued” merely because post-commit cleanup or network delivery failed. A client with an uncertain result retries the same key. If rollback itself fails, stop admission and recover from disk before describing the outcome.

### 5.3 Startup and migrations

Current service tables are `TBReceipt`, `TBAudit` and `TBPeriodLock`, outside the public Doc surface. Keep them in the same database as the book. Do not expose them through generic document routes or move them to another database.

**Target:** add an ordered, versioned service-migration ledger, with checksums and compatible-version checks. Preserve existing rows, receipts, audit history, locks and credential access. Failed migration or an unsupported on-disk version makes readiness fail; it must not silently create fresh books. The upstream patch runner's failure records must be checked, not just its function return.

Create a verified backup before a migration that changes existing data. Test both a new database and upgrade from the deployed schema. No automatic database replacement, table dropping or audit/receipt purge is part of this spec.

Company configuration remains the one-time `company.configure` operation. Configure the already-open Taikun file atomically, using supplied fiscal dates and company details. If setup fails, roll back configuration and defaults; retry must not produce a second chart or lose unrelated records. Do not infer opening balances or migration history from a company name.

## 6. Public contract and compatibility

The baseline contract is `server/contracts.ts`, exposed at authenticated `GET /api/v1/contract`.

- HTTP: `POST /api/v1/operations/<action>` with the typed JSON payload.
- MCP: `POST /mcp`, SDK Streamable HTTP, stateless, bearer-authenticated.
- MCP tool name: `books_` plus the action with dots replaced by underscores.
- Liveness and readiness: `/healthz` and `/readyz`, outside `/api/v1`, without financial data.
- Browser session exchange remains `/api/v1/session` with the current origin and cookie controls.

### 6.1 Existing operations

| Actions                                      | Contract notes                                                           |
| -------------------------------------------- | ------------------------------------------------------------------------ |
| `company.status`, `company.configure`        | One company; configuration is admin-only and idempotent                  |
| `schema.list`, `schema.get`                  | Only admitted accounting metadata, including server-owned field behavior |
| `document.list`, `document.get`              | Current named search/pagination; no raw engine query language            |
| `document.create`                            | Draft/record create; `schema`, `data`, `idempotencyKey`                  |
| `document.update`                            | `schema`, `name`, `data`, `expectedVersion`, `idempotencyKey`            |
| `document.submit`, `document.cancel`         | `schema`, `name`, `expectedVersion`, `idempotencyKey`                    |
| `report.list`, `report.run`, `report.export` | Four admitted financial reports; CSV export remains supported            |
| `period.list`, `period.close`                | Close is admin-only; `through`, `reason`, `idempotencyKey`               |
| `audit.list`                                 | Committed audit summaries; target extensions below                       |
| `connections.status`                         | Shows unavailable/unconfigured integrations honestly                     |

There are 17 baseline admin-visible MCP tools. Other roles see only admitted capabilities. Tests must verify names and schemas, not assume every role sees 17 forever.

Current writable records: Account, Party, Address, Item, Tax, SalesQuote, SalesInvoice, PurchaseInvoice, Payment and JournalEntry. Additional reads: AccountingLedgerEntry, Currency, NumberSeries, UOM and PaymentMethod. Raw ledger writes, service metadata, credentials, unknown schemas and child-table writes outside their parent command remain unavailable.

### 6.2 Explicit target changes

- Add required `reason` (3–500 characters) to `document.cancel`. Retain its version/key requirements. Adapt Tabler and MCP discovery with the server change. A missing reason gets an actionable 400; document this change for existing callers.
- Add bounded optional audit filters for principal, record, action, date interval and outcome. Keep default `audit.list` behavior compatible with current committed summaries. Failure/replay attempts are distinguishable from committed accounting changes.
- Add a generated per-attempt request ID and HTTP `X-Request-Id`; carry equivalent correlation in MCP errors/audit. A new request ID must not replace the stable receipt ID on replay.
- Preserve successful write bodies as `{ result, receipt }`. Return the stored result/receipt on replay. That snapshot is historical; callers re-read the document for current state. Do not add a differing replay flag inside the stored accounting result.
- No new company path parameter, wildcard scope, generic delete, period unlock, alternate route family or new HTTP framework in this revision.

### 6.3 Errors and retry behavior

A shared classifier produces `{ error: { code, message, requestId, details? } }`. HTTP maps status; MCP returns a tool error with the same safe code/message. Protocol initialization/auth errors remain transport errors. Never expose SQL, paths, stacks, tokens or raw documents in public internal-error messages.

| Condition                                             | HTTP target | Code / caller behavior                                                       |
| ----------------------------------------------------- | ----------- | ---------------------------------------------------------------------------- |
| Invalid input or accounting validation                | 400         | `invalid_request` / `validation_failed`; correct input                       |
| Missing, invalid, expired or revoked credential       | 401         | `unauthorized`; obtain valid access                                          |
| Role, company, host or origin refused                 | 403         | Preserve specific lowercase codes; do not retry unchanged                    |
| Unknown/unadmitted schema, document, report or action | 404         | Preserve explicit not-found/unavailable codes                                |
| Duplicate record                                      | 409         | `duplicate_record`; inspect existing record                                  |
| Stale record version                                  | 409         | `version_conflict`; re-read before a new command                             |
| Changed payload under the same key                    | 409         | `idempotency_conflict`; do not create a new key blindly                      |
| Locked date or invalid lifecycle                      | 409         | `period_locked`, `invalid_state` or `immutable_record`                       |
| Queue full, unavailable owner, recovery required      | 503         | Safe retry guidance, same mutation key when outcome is uncertain             |
| Unexpected failure                                    | 500         | `internal_error`, safe message and correlation; reconcile using the same key |

Keep existing login throttling. Do not log every payload to obtain request correlation.

## 7. Identity and authority

Keep the current single-company principal model and private credential registry for this increment. Do not add `control.db`, multi-company scopes or a user-management API as an incidental rewrite.

| Role         | Authority                                                                      |
| ------------ | ------------------------------------------------------------------------------ |
| `reader`     | Admitted reads and reports                                                     |
| `bookkeeper` | Reader authority plus create/edit drafts and post accounting entries           |
| `admin`      | Bookkeeper authority plus company configuration, cancellation and period close |

Agents normally receive named bookkeeper credentials. Administrative identity must be granted deliberately. Do not silently broaden the current cancellation role.

**Target hardening:**

- Use an internal trusted execution context. Principal, role, company, transport and request ID are never caller-controlled accounting fields.
- Recheck credential status and authority when a queued mutation starts, not only when HTTP/MCP first accepted it. A disabled or expired credential must not retain authority while waiting in the queue.
- Preserve browser HttpOnly, Secure-on-HTTPS, SameSite=Strict sessions; host/origin checks; bounded session lifetime; and per-request credential revalidation. Do not replace browser sessions with tokens in URLs or local storage.
- Extend credential metadata compatibly for stable credential ID, creation time, optional expiry and revocation. Existing credentials without these optional fields keep their current expiry semantics. A malformed registry fails closed.
- Serialize registry writes and use a recoverable atomic provisioning sequence. Current filenames replace `:` with `-`; distinct principal IDs must not collide on credential paths. A failure between registry publication and token delivery must not leave a hidden active credential or silently create a new owner.
- Hashes belong in the registry. Secret delivery files may exist locally with 0600 permissions, as they do today; do not claim no plaintext secret exists anywhere. Never include secrets in audit, CI, bundles or errors.
- Missing auth state beside existing books requires explicit administrative recovery. It is not permission to reset ownership or erase books.
- Clear engine principal context for successful reads, rejected calls, replays, failures and writes. Verify normal documents and child rows use the right actor. Upstream singleton/migration rows may use system metadata; the service audit must still identify the responsible user action. Do not claim every physical row already has a user actor.

## 8. Accounting safeguards

### 8.1 Idempotency and versions

Every accounting mutation requires an `idempotencyKey` on HTTP and MCP, including configuration, create, update, submit, cancel and close. A browser retry can also duplicate money records; there is no browser exemption.

Retain current key bounds: 8–128 characters, `[a-zA-Z0-9_.:-]`. Keys are scoped to the company, authenticated principal and key. The physical database already supplies the company boundary.

**Target:** use a structured composite key, not ambiguous delimiter concatenation. The current implementation concatenates actor and key with `:`, although both allow `:`. Upgrade existing rows without dropping replay protection. Use the stored receipt actor plus its exact prefix to recover legacy keys; do not split at the first colon. Stop migration on an ambiguous or malformed row rather than guess.

The current request hash covers the action and parsed payload. Preserve old hash behavior/versions for stored receipts. Logical payload changes, including version preconditions, conflict under an existing key. A request delivered through HTTP and retried through MCP must resolve to the same command and receipt.

No 30-day receipt expiry. Retain replay protection for the life of the accounting record in this release. Import-source deduplication will later be a separate rule: a new request key does not make the same bank transaction a new economic event.

Update, submit and cancel require the last returned `expectedVersion`. Same-version competing updates have one winner. Clients cannot set attribution, lifecycle flags, computed totals or child system metadata. Schema-driven UI fields do not replace service-side validation.

### 8.2 Period locks and corrections

Preserve current close-through behavior: no reopening in this revision. Unresolved drafts in the proposed period block close. Closing a period is a date lock, not proof that bank reconciliation or accountant review is complete.

Validate effective accounting dates on creation, update, posting and cancellation, including dates resolved by upstream defaults or formulas. An admitted posting type without a valid accounting-date mapping is refused, not merely logged and exempted. Pure metadata records have no posting date; structural account edits affecting existing ledger history remain refused.

Posted documents cannot be edited or deleted through public operations. Cancellation uses the upstream reversal lifecycle, retains original evidence and requires a reason. Do not describe upstream cancellation as physically immutable storage: Books may mark original entries as reverted while adding reverse entries. Do not cancel a closed-period document by choosing a different caller-supplied date. A later open-period correction can be a separate journal with references; a new correction workflow needs its own contract.

### 8.3 Money and reports

Keep money as decimal strings at API/MCP boundaries and use the engine's money operations. Do not recompute accounting totals in Tabler or convert monetary inputs to JavaScript floating-point values for business decisions.

Validate report names, filter names, types, select values, real dates and valid date ranges. Reports and CSV exports must use the same committed ledger and filter definitions. Retain the existing CSV formula-injection protection.

The inherited report code contains numeric conversions. Do not assert that a balanced trial balance or parity with the same engine proves every report/account classification correct. Acceptance needs independently calculated expected postings and report totals, including refunds/credits, cancellations and rounding. Adding cash flow, aged AR/AP or US filings remains separate work. E6 uses the United States chart in `docs/specs/2026-09-15-us-chart-and-year-end-close.md`. Year-end close is specified there as YE1; it is not implemented in this increment.

## 9. Audit and operational truth

Retain `TBAudit` as the append-only record of committed accounting operations. Write it atomically with the operation and success receipt. No public operation can edit/delete it or insert caller-supplied audit metadata.

**Target:** add a separate `TBOperationAttempt` record for execution attempts, with request ID, trusted principal/credential reference, HTTP/MCP source, action, record reference, payload hash, timestamps, outcome, safe error code and optional committed receipt ID. No raw token or full failed document payload belongs here.

- The first committed operation has one stable success receipt and committed audit entry.
- Replays can create attempt evidence but never a second accounting commit entry.
- Failed mutations record their failure after the accounting transaction has rolled back. Writing the only failure event inside the rolled-back transaction loses it.
- A post-commit transport failure is an uncertain response, not a failed accounting operation.
- Authentication failures go to a bounded structured security log without a company-write bypass. If storage is unavailable and a failure event cannot be persisted, report degraded/unready state and the logging failure; do not claim an unbroken audit record.
- Preserve existing audit records. Access remains company-scoped, with raw evidence limited to the appropriate future document/data permissions.

A shared policy function evaluates principal, operation, record/version and dates. Future amount limits or supplier rules can use this boundary, but no new policy is silently activated by an implementation agent.

## 10. Hosting, backup and delivery

Preserve the actual deployment:

| Setting          | Current value                                                 |
| ---------------- | ------------------------------------------------------------- |
| Endpoint         | `https://books.taikunai.com`                                  |
| Runtime/edge     | Node 22, systemd, Caddy; no Docker migration                  |
| Listener         | Loopback port `8140`; `BOOKS_PORT`                            |
| Origin           | `BOOKS_ORIGIN=https://books.taikunai.com`                     |
| Data             | `BOOKS_DATA_DIR=/var/lib/taikun-books`; local default `.data` |
| Book             | `taikun.sqlite` under the data directory                      |
| Identity         | Private `auth.json` and locally delivered token files         |
| Release identity | `BOOKS_REVISION`, returned by `/healthz`                      |
| Capacity         | 1 GB Lightsail `micro_3_0`, 40 GB disk, 1 GB swap (resized from 512 MB on 2026-09-14 after E8 evidence) |
| Limits           | 640 MB service limit (`MemoryHigh` 512 MB); 384 MB Node old-space; `deploy/taikun-books.service` is the source of truth |
| Backups          | systemd timer, 04:15 UTC plus jitter, 14-day local retention  |

Do not introduce port 8120, new host variables, a second backup scheduler, Nginx, supervisor or idle runtime settings without a design change. Keep the tested stateless JSON MCP transport behind Caddy. Do not prescribe streaming-specific proxy settings that the current transport does not require; test the edge with the actual SDK.

Backups use SQLite's online backup API, integrity checks and a hash manifest. They are local recovery copies, not protection against losing the VM. Do not add paid off-host storage under this task; bring that design/cost decision here before real financial intake relies on it.

**Target recovery acceptance:** verify hash, integrity, application schema/version and company identity before restore. Stop admission and obtain exclusive ownership. Handle WAL/SHM files as part of a tested offline sequence; never just copy a live main database. Retain a verified pre-restore copy. Include fresh-host recovery where no destination file exists. Authentication is separate from a book backup; document its recovery without exporting secrets into public artifacts. Stream file hashing rather than reading a growing database into memory on this VM.

Release scripts must check artifacts and service-account read/search permissions, validate startup/readiness and preserve a rollback path before declaring success. Keep books and credentials outside release directories. Exclude tests, temporary files and unnecessary build output from future production packages where they are not required at runtime.

Private `6th-Element-Labs/taikun-books` owns source and merges. Public `6th-Element-Labs/taikun-books-ci` owns verification only. Source snapshots are public, even if their refs are later deleted. No secrets, company data, documents, runtime logs or private evidence may enter them. Pin the tested source/tree, record the result on the private SHA, and clean up only terminal refs owned by the task.

Implementation assignment is not deployment assignment. A later release task must name the exact revision, migration, backup, rollback and live-readback requirements. Only then may the existing VM be changed. Do not resize it or alter Pulse/ActionEngine deployments under this specification.

## 11. Bounded implementation work packages

Each package needs a separate task with an exact base SHA, named file ownership, dependencies and acceptance output. The order below is deliberate. Small transport/UI adaptations required by a contract change belong in the same reviewed task; broad redesign does not.

| ID  | Scope / likely files                                                                                                                                      | Depends on | Required evidence                                                                                                                             |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | Contract inventory, capability registry, shared safe error mapping and execution-context types; `contracts.ts`, transport adapters, typed engine boundary | Baseline   | Baseline routes/tools preserved; role-specific discovery; no raw schema/query escape; normalized HTTP/MCP errors                              |
| E2  | Owner lifecycle, bounded queue, transaction/cache cleanup, startup and crash recovery; engine adapter/service                                             | E1         | Two-owner refusal; cleanup on every startup failure; cache failure after commit; real kill/restart tests; stable disk state                   |
| E3  | Versioned service migrations and composite durable receipt keys                                                                                           | E2         | Upgrade from deployed schema; old receipts replay; delimiter collisions isolated; failed migration leaves recoverable data; no receipt expiry |
| E4  | Cancellation reason, strict date checks and committed/attempt audit separation; narrow Tabler change                                                      | E3         | Version/reason/period rules on both transports; failure event survives rollback; retry has one committed audit entry                          |
| E5  | Atomic credential provisioning, collision-free delivery, expiry/revocation and execution-time revalidation                                                | E1–E4      | Legacy owner still works; no orphan active credential; queued revoked write refused; browser-session revocation; no secrets in outputs        |
| E6  | Read purity, strict report filters and independent accounting/report fixtures                                                                             | E4–E5      | Expected ledger entries and totals; deterministic report/export parity; no read-side writes; decimal/rounding boundaries                      |
| E7  | Backup/restore and release preflight acceptance                                                                                                           | E3–E6      | Fresh-host restore; corrupt/wrong-company/version refusal; active-owner refusal; permission/startup failure leaves rollback available         |
| E8  | Integration acceptance and handoff to other workstreams                                                                                                   | E1–E7      | Full reproducible evidence, schema/contract change notes, exact source SHA and honest remaining gaps                                          |

This is not a blanket instruction to run these in parallel. The owner can later assign independent work after shared contracts land. If two tasks need the same mutable module, serialize them or explicitly reassign ownership.

### Implementation-agent rules

1. Verify the supplied base SHA and inspect existing code first. Reuse passing implementation; do not reimplement completed foundation work.
2. Stay within the assigned package and approved contract. Return any missing product decision here with the exact conflict and a recommendation. Do not improvise a broader architecture or approval policy.
3. Use synthetic isolated databases and documents. No live company setup, imports, external communication or payment actions.
4. Return a reviewable diff/PR, test commands/results, migration and compatibility notes, source SHA and unresolved issues. Changed wording is not a passed acceptance test.
5. Follow merge and deployment authority in the assigned task and existing user instructions. An implementation-only assignment does not grant live deployment or financial operations. Do not add approval steps for routine work already authorized. Future model selection and dispatch are made by the owner; this spec does not start agents or select a model.

## 12. Acceptance matrix

| Area                            | Required checks                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inherited engine                | Run the actual Node test runner. Record discovered test files and assertion count; do not silently omit failing files or claim all upstream tests from a hardcoded number                                                                                                                                                                                                         |
| Build boundary                  | Built dependency graph excludes executable desktop/UI modules; targeted startup/error/export tests cover globals and IPC; guard comments/type-only imports correctly                                                                                                                                                                                                              |
| Compatibility                   | Current 17-action baseline and role subsets remain discoverable; published schema includes deliberate changes; existing Tabler operations still work                                                                                                                                                                                                                              |
| Authority                       | Reader writes refused, bookkeeper admin operations refused, caller identity/metadata injection refused, queued revoked credentials refused                                                                                                                                                                                                                                        |
| Concurrency                     | One of two same-version updates wins; different actors never share active context; reads cannot see partial postings; overload is explicit                                                                                                                                                                                                                                        |
| Idempotency                     | HTTP→MCP and MCP→HTTP replay, concurrency, restart, lost response after commit, legacy migration, changed payload and actor/key delimiter cases                                                                                                                                                                                                                                   |
| Crash                           | Kill a child process after document changes, during ledger writes, before commit and after commit before response; reopen with stale-lock recovery; verify records, numbering, audit and receipts                                                                                                                                                                                 |
| Commit truth                    | Inject rollback and post-commit cache/serialization/response faults separately; never mislabel committed data as rolled back                                                                                                                                                                                                                                                      |
| Accounting                      | Independently expected accounts, dates, amounts, party balances and report totals; original engine parity is an additional check, not the sole oracle                                                                                                                                                                                                                             |
| Locks/corrections               | Defaulted and explicit dates, create/update/submit/cancel, missing date mapping, unresolved drafts, reason, closed-period reversal and account-structure history                                                                                                                                                                                                                  |
| Audit                           | One committed event per effect; separate attempts; failure survives rollback; attribution including children and singleton changes; no public audit mutation                                                                                                                                                                                                                      |
| Credentials                     | Initial and interrupted bootstrap, concurrent provisioning, filename collisions, expiry, disable/revoke, existing-owner compatibility, secret redaction                                                                                                                                                                                                                           |
| Recovery                        | Online backup, streaming hash, integrity/schema/identity checks, offline and fresh-host restore, active-owner rejection, retained rollback copy                                                                                                                                                                                                                                   |
| Resource use                    | Hold one isolated active job, fill 32 waiting slots and reject the next admission. Exercise a 200-row read and a valid 200-child-row write. Run all four reports over a deterministic synthetic fixture of 1,000 posted two-line journals (2,000 ledger entries) and 200 parties under the unit file's `--max-old-space-size`, and assert peak heap and RSS below the unit's limits. E8 found the fixture exceeds the original 512 MB budget (≈375 MB RSS against a 320 MB `MemoryMax`); the budget was raised to a 1 GB bundle rather than trimmed, recorded in `docs/HOSTING.md` |
| Release, if separately assigned | Exact CI-verified artifact, production-user permissions, edge/auth/MCP probes, backup receipt, source readback and rollback; no test data in live books                                                                                                                                                                                                                           |

Command baseline: `npm run check`, `npm run test:browser` for browser/contract changes, and `git diff --check`. Add focused tests for new requirements. Do not repeatedly broaden tests after the required gates pass without a new failure, code change or unresolved concern.

Success is a reusable, verified accounting service with stable interfaces and recovery behavior. A balanced trial balance, one demonstration workflow, a green CI run or a healthy VM alone does not close this increment.

## 13. License and remaining decisions

Retain `LICENSE`, upstream attribution and modification notices. The repository identifies the program as AGPL-3.0-only. The license includes conditions for modified programs used over a network; “internal use means no obligation” and “separate HTTP services automatically solve licensing” are not approved conclusions. Review source availability for the actual deployment/audience and any later commercial boundary against the [upstream license](https://github.com/frappe/books/blob/a79a1e3b03f424805ad094e2fd8731d04f84d36f/LICENSE). Do not publish private financial data or credentials as part of a source offer. A public CI scratchpad is not the product's source-distribution policy.

Decisions to return here before the relevant later work:

- Confirm the supplied bank/current-system facts, fiscal setup and opening balances.
- Select financial providers/accounts and define owner-funded-expense treatment in the banking scope.
- Define authority for sending, collections, funds movement, filing and administrative agent actions.
- Choose off-host recovery, retention and any added operating cost before relying on the service for financial records.
- Decide commercial tenancy, additional currencies/jurisdictions and identity-provider integration only when needed.

None of these permits an implementation agent to replace the chosen core or expand the current engine increment.

## 14. Revision 2 review record

This revision replaces the greenfield plan with a specification against the existing foundation. It removes repository recreation, Fastify/Docker/multi-company drift, destructive source deletion, optional HTTP idempotency, 30-day receipt expiry, cache-authority claims, warning-only lock bypasses and unqualified license claims. It distinguishes baseline evidence from target work, keeps the current API/MCP vocabulary, and adds bounded ownership, upgrade/recovery rules and independent acceptance criteria.

No application code, database, cloud configuration, deployment or agent assignment is changed by this document review.
