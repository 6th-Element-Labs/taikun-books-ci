# Customer instances and bring your own AI key

The first customer sees a clean Books workspace, creates a company, and uses credentials and data from their organization. Each company gets its own Books process, database volume, credentials, private network and LiteLLM proxy. Use Atlas preprod's pattern of an OpenAI-compatible gateway and a named model route. Books calls the single `books-receipt` route for document extraction. The proxy uses the customer's OpenAI project key to call GPT-6 Luna. Books uses a separate internal LiteLLM credential. People and MCP agents use Books credentials with their own roles.

The guided install below is the first step. The hosted setup wizard, consent and secret management are part of the customer release checklist.

## Guided install

Use Linux or a compatible workstation with Git, OpenSSL, and Docker Compose v2.30 or later. Use an approved Books release checkout. Give each live company a dedicated host with an encrypted disk, restricted Docker access and a customer-owned HTTPS origin.

```sh
deploy/customer/instance "$PWD/../acme-books-state" init acme 18141 https://books.acme.example acme.example
```

Terminate TLS on the same host with a reverse proxy to `127.0.0.1:18141` and pass the original Host header. For a local sample instance, omit the HTTPS origin and domain.

### Customer email and first sign-in

Create `mail.env` in the private instance directory with mode `0600`. Use a company-owned forwarding address and configure the mail provider to deliver it into the selected IMAP inbox.

```dotenv
BOOKS_MAIL_ADDRESS=receipts@acme.example
BOOKS_IMAP_HOST=imap.acme.example
BOOKS_IMAP_USER=receipts@acme.example
BOOKS_IMAP_PASSWORD=replace-with-mailbox-secret
BOOKS_IMAP_FOLDER=INBOX
BOOKS_SMTP_HOST=smtp.acme.example
BOOKS_SMTP_PORT=587
BOOKS_SMTP_USER=books-accounts@acme.example
BOOKS_SMTP_PASSWORD=replace-with-smtp-secret
BOOKS_MAIL_FROM=books-accounts@acme.example
```

IMAP requires TLS and uses port 993 by default. Set `BOOKS_IMAP_PORT` for another TLS port. SMTP requires STARTTLS. Domain-restricted sign-in needs a working SMTP sender for verification. With no IMAP connection, Receipts displays that email forwarding is disabled.

```sh
deploy/customer/instance "$PWD/../acme-books-state" up
deploy/customer/instance "$PWD/../acme-books-state" invite-owner owner@acme.example
```

Share the resulting one-time invitation link with the first owner privately. It expires in one hour. The owner accepts, verifies their work address if required, signs in, and sets up the company. Public signup starts disabled. Keep the owner recovery key and instance files in operator custody. The first owner can invite named users and create scoped MCP credentials.

### Connect OpenAI

As an administrator, open **Workspace → Connections → AI extraction**. Enter a dedicated OpenAI project API key and select **Test and save key**. Books sends a synthetic completion through the same private LiteLLM route used by intake. It saves the key only after a successful check. Use **Test connection** to check an active key. To rotate, test and save the replacement before revoking the previous key at OpenAI. **Disconnect AI** turns off model extraction and leaves manual and deterministic workflows available.

Books encrypts this key in the customer data volume using a separate secret generated in `books-ai.env`. Preserve the encryption secret for recovery, and exclude it and the encrypted provider settings from routine accounting exports. LiteLLM has no published host port. Prompt logging, telemetry and database spend/error logging are disabled. Before processing actual documents, agree which data the provider receives and verify provider retention and region. Older installations that used an environment-based key retain their operator commands.

### Connect a token-capable MCP client

The Books server already serves Streamable HTTP at `https://<your-books-host>/mcp`. Sign in to your company, open **My account → Agent tokens**, and create a **Reader** token for the first connection. The key is displayed once. Keep it in your client’s secret settings. Configure the client to send it in the HTTP Authorization bearer header, then list tools and call `books_company_status` to verify the company. Revoke the token from **Agent tokens** when you disconnect the client. Agents can use accounting tools within their assigned role. Personal credential changes require a human account.

## Customer release checklist

| Area | Delivery and acceptance |
| --- | --- |
| Provisioning | Versioned install and upgrade with a dedicated HTTPS origin, host sizing and patching, encrypted volumes, separate credentials and backups, and rollback. Prove two fresh companies cannot exchange data, sessions, MCP credentials, mailbox or gateway credentials. |
| Admin and identity | First-owner setup and recovery. Invite and disable named users. Configure the customer domain, roles and approvals. Verify session revocation, password reset delivery and MCP-key expiry, rotation and revocation. Add MFA and optional customer SSO with audited recovery. |
| Company setup and migration | Collect legal name, jurisdiction, functional currency, fiscal year, time zone and chart of accounts. Validate opening balances, AP/AR, outstanding bank lines and source references. Import customers, vendors and history with preview, duplicate detection and a reconciliation report. US/USD is the first supported package. |
| Documents and email | Provision a company-owned inbound address and recovery mail. Configure forwarding and sender policy, duplicate handling, evidence and processing alerts. Forward a synthetic paid receipt and unpaid bill. Check the owner can correct and approve the draft and trace it to the original attachment. |
| Bring your own AI key | Test the administrator-only **Connections → AI extraction** flow with the customer project. Close remaining usage, spend and redacted support reporting work. Publish which data leaves Books and for what purpose. Qualify each additional provider/model with receipt, invoice and attachment fixtures. Keep the guided OpenAI path as the initial install route. |
| Bank, cards and reconciliation | Test CSV/OFX import, matching, deduplication and reconciliation against a statement. Add a live connector for the customer's institution if they need one. Gate each action on the user's Books role and preserve the original transactions. |
| Accounting acceptance | Have the customer bookkeeper verify one full month using a sample company, then a controlled shadow close. Tie reports to the source trial balance, AP/AR, cash and bank statement. Verify corrections, period locks, audit export and reopening/escalation policy. |
| Planning | Upload a customer workbook. Verify formula edits persist, a copy supports what-ifs, actuals drill down to Books transactions, and an approved scenario rolls forward. Check spreadsheet exports with formulas intact. |
| API and MCP | Give the customer scoped HTTP/MCP credentials, examples and a list of tools. Verify upload and draft flows, retries, idempotency, revocation, negative permissions, and application approvals for posting or promoting forecasts. |
| Operations and support | Monitor uptime, processing and backup age, disk, mail, model errors and spend. Define support access, retention, restore targets, incident response and escalation. Drill one full restore into an isolated environment. |
| Commercial and legal | Deliver the required offer for corresponding source for network users and include third-party notices. Agree order form, data-processing and provider terms, supported scope and costs. Define customer export, credential revocation, data deletion and backup expiry at offboarding. |
| External release gate | Run an internal synthetic rehearsal. Put the source offer in place and verify isolation before giving a customer access to a guided sample-data pilot. Confirm restore, credential handoff and customer sign-off before accepting real data. Verify exact release revision and end-to-end operation at the customer origin. |

### Use the shared LiteLLM gateway

For a shared deployment, provision a gateway virtual key for this Books
installation. Add a mode-0600 shared-ai.env to the private instance directory
with BOOKS_LLM_BASE_URL set to the HTTPS inference base URL ending in /v1,
BOOKS_LLM_API_KEY set to the dedicated virtual key, BOOKS_LLM_GATEWAY set to
litellm, and BOOKS_LLM_MODEL set to books-receipt-byok. Keep books-ai.env in
place to preserve the encryption key. Start the instance with the usual up
command. Workspace → Connections still tests and encrypts each customer's
OpenAI project key in that Books instance.

The shared gateway uses a restricted inference endpoint. It keeps management
and database ports on its host. Use Act for workflow usage and operational
alerts. See the [shared service requirements](specs/2026-12-10-shared-model-gateway.md).
