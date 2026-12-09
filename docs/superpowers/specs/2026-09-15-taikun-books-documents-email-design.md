# Taikun Books — documents and email (D1)

**Date:** 2026-09-15
**Status:** Approved for implementation
**Depends on:** engine spec workstream 5, Plan live inbox (`projectplanner/inbox_source.py`)

Taikun Books is an agentic QuickBooks. This increment stores evidence and attaches it to records. It listens for mail the same way Plan does. It does not post the ledger from a message.

## 1. Locked product facts

- Send-to address: `books@taikunai.com`.
- That address is a **Google Workspace alias**, not a new paid mailbox.
- Real mailbox: `atlas@taikunai.com`.
- Do not alias onto `plan@taikunai.com`. Plan and Books both mark mail seen.
- Operator creates a Gmail filter: delivered to `books@` → label `Books`.
- Books polls only the `Books` folder/label.
- A message is kept only when `To`, `Cc`, `Delivered-To`, or `X-Original-To` contains `books@taikunai.com`.
- Other `atlas@` mail is not ingested.
- Outbound mail from the IMAP user is skipped.
- Extraction is attachment text only. No LLM. No Auto-Add. No ledger post from mail.
- HTTP and MCP share the same operations.
- One company, Taikun. No plus-project routing.
- Tests use synthetic mail and files only.

## 2. Why not a second process

Plan runs `jobs.py poll_inbox` as a oneshot. Books has one writer lock on `taikun.sqlite`. A second Node process cannot open the live file.

The running service owns the poll. `mail.poll` is an admitted write. When IMAP env is set, the process also polls every 5 minutes on an internal admin actor (no token hash, so `setAuthorize` is not used). A systemd timer may curl the same operation when `BOOKS_INBOX_TOKEN` is set.

## 3. Store (schema v7)

`scripts/taikun/service-schema-version.json` becomes `{ "version": 7 }`.

**TBMailMessage**

| Column | Role |
| --- | --- |
| `messageId` | PK. RFC822 Message-ID, or `subject:date` if missing |
| `subject` | string |
| `fromAddr` | string |
| `toAddr` | string |
| `received` | ISO string |
| `extractedText` | text, may note “could not extract” |
| `actor` | who ingested |
| `created` | ISO string |

**TBEvidence**

| Column | Role |
| --- | --- |
| `id` | UUID PK |
| `sha256` | unique file digest |
| `filename` | original name |
| `mimeType` | string |
| `bytes` | integer |
| `extractedText` | text or empty |
| `messageId` | nullable FK to mail |
| `actor` | string |
| `created` | ISO string |

Bytes live at `{dataDir}/evidence/{sha256}` with mode `0600`. Same digest reuses the file and the row.

**TBEvidenceLink**

| Column | Role |
| --- | --- |
| `id` | UUID PK |
| `evidenceId` | FK |
| `schema` | `SalesInvoice` \| `PurchaseInvoice` \| `Payment` \| `JournalEntry` \| `BankLine` |
| `recordName` | document name or `TBBankLine.name` |
| `actor` | string |
| `created` | string |

Unique `(evidenceId, schema, recordName)`.

## 4. Operations

| Action | Role | Write | Payload |
| --- | --- | --- | --- |
| `mail.poll` | admin | yes | `{ idempotencyKey }` |
| `mail.list` | reader | no | `{ limit?, offset? }` |
| `evidence.ingest` | bookkeeper | yes | `{ filename, mimeType, contentBase64, messageId?, subject?, fromAddr?, toAddr?, idempotencyKey }` |
| `evidence.list` | reader | no | `{ messageId?, schema?, recordName?, limit?, offset? }` |
| `evidence.get` | reader | no | `{ id }` — metadata plus `contentBase64` |
| `evidence.attach` | bookkeeper | yes | `{ evidenceId, schema, recordName, idempotencyKey }` |
| `evidence.detach` | bookkeeper | yes | `{ evidenceId, schema, recordName, idempotencyKey }` |

`contentBase64` max decoded size is 4_000_000 bytes. Express JSON limit is 8mb.

`mail.poll` with no IMAP env returns `{ disabled: true, polled: 0, stored: 0 }`. It still consumes the idempotency key.

IMAP login failure is `503 mail_unavailable`. The process stays ready.

Attach to a missing record is `404 not_found`.

`connections.status` path `email` is `admitted` when the mailbox port is configured, else `not_configured`. `company.status` `capabilities.emailIntake` follows the same rule.

## 5. Mailbox port

```ts
export type MailboxMessage = { id: string; raw: Buffer };
export type MailboxPort = {
  configured: boolean;
  fetchUnseen(folder: string): Promise<MailboxMessage[]>;
  restoreUnseen(id: string): Promise<void>;
};
```

Tests inject a memory mailbox. Production uses IMAP (`imap.gmail.com`) when `BOOKS_IMAP_USER` and `BOOKS_IMAP_PASSWORD` are set.

Env (VM only, not git):

- `BOOKS_IMAP_HOST` default `imap.gmail.com`
- `BOOKS_IMAP_USER` = `atlas@taikunai.com`
- `BOOKS_IMAP_PASSWORD` = Gmail app password
- `BOOKS_MAIL_ADDRESS` default `books@taikunai.com`
- `BOOKS_IMAP_FOLDER` default `Books`

## 6. Tabler

- Nav item Inbox → `#inbox`.
- Inbox lists messages and files. Bookkeeper can attach from that page.
- Existing record screens list linked evidence and allow attach/detach.
- One `h1` per view. No new CSS file. No second `:root`.

## 7. Out of this increment

LLM extraction, Auto-Add, ledger post from mail, sending mail, `PaymentFor`, live SVB, a second mailbox seat, plus-address project routing.

## 8. Evidence

`npm run check`. `git diff --check`. Browser check visits `#inbox`. Public CI must not contain IMAP passwords or live mail.
