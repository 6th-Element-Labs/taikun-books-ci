# Local operations

Node 22 LTS is the CI baseline. The HTTP/MCP process binds to localhost. Set `BOOKS_ORIGIN` to the exact external origin if a reverse proxy is introduced. The hosted instance uses Caddy TLS and separate VM-local credentials. See `docs/HOSTING.md` for the deployment record.

Runtime files are under `BOOKS_DATA_DIR` (default `.data/`):

- `taikun.sqlite`: accounting data, receipts and period locks.
- `auth.json`: scoped principal records and hashed access keys.
- `auth.lock`: exclusive lock for registry writes.
- Token delivery files, mode 0600. Identities without `:` use `<identity>.token`. Identities with `:` use an escaped name so `foo:bar` and `foo-bar` do not share a file. Revoke with `node dist/server.cjs credential revoke <identity>`.
- `auth.json` and token files are a separate private copy. A book backup does not contain them. If they are missing beside `taikun.sqlite`, copy those files from the operator offline store onto the data directory. Do not mint a new owner. Do not put those files in a release archive or public CI.
- `backups/`: consistent SQLite backups and SHA-256 manifests.

Use `npm run backup` while the service is running. It uses SQLite's backup API, then checks integrity and records a streaming SHA-256 hash with company identity and service schema version. It does not copy only the main file while ignoring live WAL state.

Restore is offline:

```sh
# Stop the accounting process first.
npm run restore -- /absolute/path/to/verified-backup.sqlite
npm start
```

Restore rejects an active owner lock, a corrupt hash, a newer service schema, and a different company identity. It verifies integrity, retains the replaced database as `taikun.sqlite.before-restore`, and can restore onto a fresh host with no destination file. Authentication files are separate and are not included in a database-only backup. Restore has been tested with synthetic local data; no production recovery claim is made.

The owner lock uses a heartbeat. Following a process crash, wait for its 30-second stale interval rather than removing a potentially live lock. Do not run multiple workers against one company file. An offline restore requires both the backup file and its `.json` manifest.

No scheduler, inbox poller, financial gateway or bank payment executor starts in this release. No external credential from ActionEngine has been copied.

## Credential history and backup custody

The accounting audit and idempotency store retain execution metadata. Passwords are omitted from credential-management audit requests. Agent keys and invitation links are disclosed only in the initial successful response. An idempotent retry returns the issued record's metadata with `secretDisclosed: false`. Revoke and replace a key when its initial response was lost.

Service schema 15 removes earlier disclosures from the active database and checkpoints SQLite. Treat copies made before the upgrade, including migration and rollback snapshots, as restricted credential-bearing backups. Verify the sanitized release and recovery posture before applying the organization's retention policy to older copies. Review and rotate any still-valid credentials that were previously retained. A database redaction cannot invalidate an already issued key or password.

## Bank statement approval and period close

A reconciliation uses one USD bank account and a statement date. Enter the previous statement opening date and balance plus a statement reference for a migrated balance. The opening must agree with the posted ledger. Each later statement starts at the prior approved ending. Enter the statement reference for a statement with no imported lines. An imported statement provides source labels for its selected rows.

Review every imported line through the cutoff. The linked payment or journal must be posted by that date and agree to the line. The approval retains outstanding ledger entries, excluded statement lines and reasons, source references, the ledger balance, and the reviewer. Use a dated correction when a reconciled document needs an adjustment.

Period close checks active bank accounts through the closing date. An administrator can document a bank reconciliation exception when a close must proceed with unresolved requirements. The close stores the account-level issues and approving human.

## Receipt funding

Configure posting accounts under Receipts before approving the first expense. Cash uses a bank or cash asset. Company cards and employee reimbursements use liability accounts. An owner advance uses the configured liability or equity account. The migration retains the existing Taikun shareholder-loan configuration when that account is present.

A reviewer can correct the imported amount, tax, vendor, date, description, expense account, and funding, then preview the journal and approve it. Tax stays in the gross expense amount. Forwarded mail and any attached file remain linked to the receipt. A possible duplicate needs a human explanation before a new posting. Posting and the approval record commit together.

## Human sign-in policy

Books uses one sign-in implementation with per-deployment settings. Admins create or invite accounts in User Management. Public signup is closed by default. Set `BOOKS_PUBLIC_SIGNUP=1` only for an instance that intentionally accepts receipt-only self-enrollment.

Set `BOOKS_LOGIN_DOMAINS` to comma-separated domains for verified work-email sign-in. This closes public signup and the browser access-key sign-in route. Scoped API and MCP keys still use their own authentication path. An allowed user completes the emailed reset challenge to verify the mailbox. A change of email clears that verification and ends browser sessions. Password changes and resets also end earlier browser sessions.

Verify two admin accounts with approved addresses and test a recovery path before enabling a domain rule on an existing instance. Production and preprod require separate credentials, data directories, and identity-provider registrations. A future OpenID Connect provider can supply verified users to the same admission and role policy. Link federated users by issuer and subject.

## Full-instance recovery

Set an immutable `BOOKS_INSTANCE_ID` for each deployment. The default for the existing installation is `taikun`. Use a separate instance ID, data directory, authentication registry, and mailbox for each other company or environment.

Run `npm run backup:full` with `BOOKS_DATA_DIR`, `BOOKS_INSTANCE_ID`, and the exact deployed `BOOKS_REVISION`. The result includes a consistent ledger snapshot, every referenced evidence file, the hash-only credential registry, and a manifest with the company identity, release and file digests. It contains no token delivery files or environment secrets. Copy a verified bundle to an encrypted store scoped to its instance. Treat the registry, password hashes and financial data as restricted.

Run `npm run restore:full -- /path/to/bundle` with the same instance ID and a new `BOOKS_DATA_DIR`. Restore verifies the identity, schema, database and all files before publishing the restored directory. Keep the original installation isolated until the restored service passes login, ledger, receipt download, reconciliation, and Planning checks. Re-provision mail, SSO, and runtime secrets through their normal secret stores. Reissue access keys whose clients lost their copies.

On the Lightsail instance, the full-backup service uses the host's temporary AWS identity to write only to its instance prefix in the private recovery bucket. Install the verified AWS CLI and set `BOOKS_RECOVERY_BUCKET` in the recovery service environment file. Keep permission to read and restore backups with recovery operators. The service verifies the checksum and encryption returned by S3. The local SQLite timer remains available for short rollback. Check both the latest off-host object and a fresh-host restore before relying on the backup schedule.

## Dependency release gate

The release preparation step runs `npm audit --omit=dev --audit-level=high`. Save a runtime SBOM with `npm sbom --omit=dev --sbom-format=cyclonedx` for each release. Validate MCP and create, import, edit, and export a workbook when changing their dependencies.

The unresolved moderate advisory GHSA-c6wh-w8c3-cv3g is reported through ExcelJS's archiver dependencies. Books builds workbooks from explicit entries and collects them in a buffer. Its workbook code does not pass user directories or ignore patterns to the archive writer. Revisit this disposition on ExcelJS upgrades.

Import CSV, OFX, or QFX files from Bank > For Review. Select the bank account before upload. CSV requires `date` and `amount` columns. Include a stable `fitid` when your bank provides it. Review and resolve the imported rows, then use Reconcile to approve the statement. The all-matched option covers every eligible line for the account and date, including rows outside the visible list.

## Opening trial balance and aging

For a new ledger, go to **Company settings → Import opening balances**. Upload a USD CSV with the columns `sourceAccount,account,debit,credit`. Use the exact Books posting account name in the second column. Enter a positive amount on one side of each row. Preview the mapping and totals before confirming the opening journal. The journal posts atomically and cannot be posted again once the ledger has entries.

Use **Financial reports → Accounts receivable aging** or **Accounts payable aging** to review balances by date. Detail shows invoice, bill, payment, and journal links. Summary groups by contact and control account. Invoices without a due date age from the invoice date. Unallocated payments and journal balances remain visible and count toward the ledger total. Reports exclude voided entries using the same convention as the existing ledger reports. Use original invoice and bill imports when an opening balance needs document-level aging.

Resolve posted payments through the Payment screen before cancelling an invoice or bill. If a payment has already cleared the bank, post a dated accounting correction.
