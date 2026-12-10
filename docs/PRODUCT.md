# Product scope

## Confirmed direction

- Taikun only, United States, initially USD.
- Reuse Frappe Books as the accounting engine. Keep SQLite and Node/TypeScript.
- Build the application from its foundations, not around a single workflow demonstration.
- Web access covers accounting work and reports. Tabler is the thin frontend.
- Books uses `#2CA01C` (QuickBooks logo green) as its primary accent, with readable green text/hover variants. Semantic error and warning colors retain their meaning.
- Agents use MCP/API. HTTP and MCP share domain operations and records.
- Third-party financial gateways provide bank/card coverage. ActionEngine's connector service supplies custom integrations.
- Email is a first-class future intake channel for documents and user instructions.
- Taikun Books is an agentic QuickBooks: as good as QuickBooks Online at the same bookkeeping job, with HTTP and MCP so an authorized agent can run that job. Do not ask this again.
- Automate routine accounting under explicit rules; surface exceptions with evidence.
- Use the existing private canonical / public CI repository topology.

## Locked company facts

See `docs/specs/2026-09-15-taikun-books-company-facts.md`. First Taikun books: calendar year 2026-01-01 to 2026-12-31, opening balances zero, SVB as the live bank label, owner-funded option F (Exclude vs equity). A later named task posts real opening amounts. Internal use is confirmed; a later commercial product remains a separate scope decision. Authority for sending messages, moving money, and filing returns is not yet defined. Current payment operations only record accounting entries.

## Foundation behavior

The first run asks for company details and fiscal dates. It creates the United States small-business chart in a US/USD company. The supplied bank label creates a ledger account under Bank Accounts; it does not establish a bank connection. No tax filing or country-compliance claim follows from this setup. The Balance Sheet is not a year-end GAAP statement until year-end close exists. See `docs/specs/2026-09-15-us-chart-and-year-end-close.md`.

The browser shows real database records and reports. Unavailable connectors, intake, and automation are labeled as unconfigured. Drafts, posting, cancellation, and receipts have explicit states. A closed period prevents backdated accounting changes; it does not prove bank reconciliation or accountant acceptance.

## Customer onboarding

New customer instances start with their own company data, sign-in, mail and agent credentials. Customers bring their AI provider key and can run Books with or without document extraction. See the [guided install and customer release checklist](CUSTOMER-INSTANCE.md).

## Shared AI gateway

Books instances keep their own ledger and authenticate independently to a shared remote LiteLLM gateway. Administrators use Model Usage in Books. Operators use Act to monitor each workload and its inference usage. See the [shared gateway requirements and rollout](specs/2026-12-10-shared-model-gateway.md).
