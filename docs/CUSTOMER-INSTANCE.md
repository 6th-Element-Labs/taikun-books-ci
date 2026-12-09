# Customer instances and bring your own AI key

The first customer sees a clean Books workspace, creates a company, and uses credentials and data from their organization. Each company gets its own Books process, database volume, credentials, private network and LiteLLM proxy. Use Atlas preprod's pattern of an OpenAI-compatible gateway and a named model route. Books calls the single `books-receipt` route for document extraction. The proxy uses the customer's OpenAI project key to call GPT-6 Luna. Books uses a separate internal LiteLLM credential. People and MCP agents use Books credentials with their own roles.

The guided install below is the first step. The hosted setup wizard, consent and secret management are part of the customer release checklist.

## Guided install

Use Linux or a compatible workstation with Git, OpenSSL, and Docker with Compose v2. Use an approved Books release checkout. Give each live company a dedicated host with an encrypted disk, a private operator account, restricted Docker access, and a customer-owned HTTPS origin. These steps start Books on loopback and work for a sample company without a provider key.

```sh
deploy/customer/instance "$PWD/../acme-books-state" init acme 18141
deploy/customer/instance "$PWD/../acme-books-state" up
deploy/customer/instance "$PWD/../acme-books-state" owner-key
```

Open `http://127.0.0.1:18141` and sign in with the Books owner key. The owner can set up the company, create named users and issue scoped MCP credentials. Treat the owner key as a recovery credential. Keep it in the customer vault and clear it from terminal and clipboard custody after use.

For hosted use, initialize with the final HTTPS origin and a comma-separated sign-in domain allowlist, for example `init acme 18141 https://books.acme.example acme.example`. Terminate TLS on the same host with a reverse proxy to `127.0.0.1:18141`. Pass the original Host header. Verify TLS, owner bootstrap and normal sign-in on the final origin. The instance command does not provision DNS, TLS, email, or a host. Public signup starts disabled. Keep the instance directory outside the source checkout and out of source snapshots.

### Connect OpenAI

```sh
deploy/customer/instance "$PWD/../acme-books-state" connect-openai
```

Enter a dedicated OpenAI project API key at the hidden prompt. The command starts the pinned LiteLLM image, checks a synthetic JSON completion through the same model route as Books intake, and restores the previous configuration if the check fails. Run the same command to rotate a key, then revoke the old key at OpenAI after verification. `check-ai` runs the synthetic check again. In Books, **Connections → AI receipt and bill extraction** shows whether the server is configured. The separate provider check confirms service access and quota at the time of the test.

LiteLLM has no published host port. Its provider key is loaded from a host file created with mode `0600` under a `0700` directory. Docker administrators can inspect container secrets. Exclude the instance configuration from routine support bundles and accounting exports. Use encrypted host storage and an authorized secret vault for recovery. LiteLLM prompt logging, telemetry and database spend/error logging are disabled. The existing Books model-call record contains metadata and a prompt hash. Before using real documents, approve what Books sends to the customer-selected provider, retention and location. The guided OpenAI route uses the provider's default endpoint.

Use `disconnect-ai` to remove the configured OpenAI key and stop the gateway. Books still supports its existing manual workflows and deterministic intake. As with the current model path, a retryable AI extraction failure retains the original document. To recover an interrupted key update, first verify the setup process has exited. Restore `gateway.env.previous` to `gateway.env` if present. If first-time setup was interrupted and you cannot verify its key, remove `gateway.env` to return to deterministic intake. Remove any stale `gateway.env.new` and empty `.config-lock`, then run `up` and, where applicable, `check-ai`. Preserve the Books volume and instance metadata, including its Compose project name, when reinstalling or upgrading.

## Customer release checklist

| Area | Delivery and acceptance |
| --- | --- |
| Provisioning | Versioned install and upgrade with a dedicated HTTPS origin, host sizing and patching, encrypted volumes, separate credentials and backups, and rollback. Prove two fresh companies cannot exchange data, sessions, MCP credentials, mailbox or gateway credentials. |
| Admin and identity | First-owner setup and recovery. Invite and disable named users. Configure the customer domain, roles and approvals. Verify session revocation, password reset delivery and MCP-key expiry, rotation and revocation. Add MFA and optional customer SSO with audited recovery. |
| Company setup and migration | Collect legal name, jurisdiction, functional currency, fiscal year, time zone and chart of accounts. Validate opening balances, AP/AR, outstanding bank lines and source references. Import customers, vendors and history with preview, duplicate detection and a reconciliation report. US/USD is the first supported package. |
| Documents and email | Provision a company-owned inbound address and recovery mail. Configure forwarding and sender policy, duplicate handling, evidence and processing alerts. Forward a synthetic paid receipt and unpaid bill. Check the owner can correct and approve the draft and trace it to the original attachment. |
| Bring your own AI key | Add an owner-only **Settings → AI** flow to add, test, rotate and disconnect a key via an encrypted secret manager. Provide redacted audit receipts, safe provider errors, spend and usage controls, rate limits and provider outage handling. Publish which data leaves Books and for what purpose. Qualify each additional provider/model with receipt, invoice and attachment fixtures. Keep the guided OpenAI path as the initial install route. |
| Bank, cards and reconciliation | Test CSV/OFX import, matching, deduplication and reconciliation against a statement. Add a live connector for the customer's institution if they need one. Gate each action on the user's Books role and preserve the original transactions. |
| Accounting acceptance | Have the customer bookkeeper verify one full month using a sample company, then a controlled shadow close. Tie reports to the source trial balance, AP/AR, cash and bank statement. Verify corrections, period locks, audit export and reopening/escalation policy. |
| Planning | Upload a customer workbook. Verify formula edits persist, a copy supports what-ifs, actuals drill down to Books transactions, and an approved scenario rolls forward. Check spreadsheet exports with formulas intact. |
| API and MCP | Give the customer scoped HTTP/MCP credentials, examples and a list of tools. Verify upload and draft flows, retries, idempotency, revocation, negative permissions, and application approvals for posting or promoting forecasts. |
| Operations and support | Monitor uptime, processing and backup age, disk, mail, model errors and spend. Define support access, retention, restore targets, incident response and escalation. Drill one full restore into an isolated environment. |
| Commercial and legal | Deliver the required offer for corresponding source for network users and include third-party notices. Agree order form, data-processing and provider terms, supported scope and costs. Define customer export, credential revocation, data deletion and backup expiry at offboarding. |
| External release gate | Run an internal synthetic rehearsal. Put the source offer in place and verify isolation before giving a customer access to a guided sample-data pilot. Confirm restore, credential handoff and customer sign-off before accepting real data. Verify exact release revision and end-to-end operation at the customer origin. |
