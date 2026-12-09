# Taikun Books contributor guide

Read `docs/PRODUCT.md`, `docs/ARCHITECTURE.md`, and `docs/BUILD-PLAN.md` before changing product scope.

- Frappe Books is the accounting core. Keep SQLite. Do not substitute ERPNext or rewrite the ledger in another language.
- The browser is a thin Tabler client. Use the existing Taikun CSS, icons, and Inter assets. The embedded Univer editor in Planning may use its React runtime. The surrounding Books UI stays in vanilla JavaScript and accounting rules stay on the server.
- HTTP and MCP call the same accounting service. Do not expose DatabaseManager.call, arbitrary methods, SQL, or mutable engine objects to clients.
- One company has one engine owner. Serialize operations, wrap each mutation and its receipt in one SQLite transaction, and reset caches after writes and rollbacks.
- Principals come from authentication. Tool arguments cannot set identity, role, company, attribution, or posting metadata.
- Require durable idempotency keys on writes and version preconditions on edits, posting and cancellation.
- Bank gateways, ActionEngine connectors, email intake and agent execution use explicit service contracts. They do not access the accounting database directly.
- Keep external sending and payment execution unavailable until an explicit user policy authorizes those actions. Recording a payment is not executing one.
- Preserve upstream attribution and license notices. Record ports and modifications in `docs/UPSTREAM.md`.
- Never commit databases, credentials, financial documents, inbox data, runtime logs, or local browser evidence. The CI source snapshot is public.
- Private `6th-Element-Labs/taikun-books` is canonical. Public `6th-Element-Labs/taikun-books-ci` is verification-only.
- Run `npm run check`, `npm run test:browser` for web changes, and `git diff --check`. Do not claim bank connectivity, reconciliation, automated bookkeeping, or a production release from these foundation checks.
