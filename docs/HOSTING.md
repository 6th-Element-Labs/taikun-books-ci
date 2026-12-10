# AWS deployment

Target: `books.taikunai.com`, a separate Lightsail VM in `us-east-1a`, matching Pulse's AWS region and Ubuntu 24.04 base.

The Linux bundle is `micro_3_0` at $7/month: 1 GB RAM, two burstable vCPUs, 40 GB SSD and 2 TB included transfer. Public IPv4 is included. The first deployment used the $5 `nano_3_0` bundle (512 MB RAM, 20 GB SSD); the E8 resource fixture showed the 1,000-journal workload peaks near 375 MB RSS under the production heap flag, above that bundle's 320 MB service limit, so the host was resized on 2026-09-14 (record below). This is the base bundle price; existing Route 53 DNS query charges, transfer overages, snapshots and the stopped rollback instance are separate.

- One Node 22 process owns SQLite. Systemd limits memory to 640 MB (`MemoryHigh` 512 MB), with a 384 MB Node old-space limit. `scripts/taikun/handoff.mjs` reads these from `deploy/taikun-books.service`, and the E8 test asserts the resource fixture fits them; change the unit file, not the numbers in prose.
- Caddy terminates HTTPS and forwards through the local connection gate on port 8141. The Books application still listens on port 8140.
- A 1 GB swap file is contained within the included disk.
- Only HTTP/HTTPS are public. SSH is restricted to the operator's current IPv4 address.
- Private runtime state lives in `/var/lib/taikun-books`, separate from versioned releases under `/opt/taikun-books/releases`.
- Owner credentials are generated on the VM and are not copied from the local development database.
- Daily verified database backups run at 04:15 UTC, with 14-day local retention. These local backups do not cover loss of the whole VM.

## Release

Package only a clean, committed, CI-verified source revision:

```sh
node scripts/taikun/package-release.mjs
```

The package contains built Node code, Tabler assets, locked production dependencies, runtime backup tools and deployment units. Upload the archive and run the candidate's `deploy/install-release.sh` with the expected source SHA and archive hash. The installer checks both, installs Linux production dependencies, confirms HTTPS on the host, backs up the current database, then switches the release symlink and restarts the Books application. If the candidate fails readiness or exact revision checks, the installer restores the previous release link and environment.

Before the first release that uses the connection gate, install the packaged `deploy/upstream-gate.mjs` at `/opt/taikun-books/ingress/upstream-gate.mjs` as root. Install and enable the packaged `deploy/taikun-books-upstream-gate.service` and check that it answers on loopback port 8141. Validate and gracefully apply the Books upstream block from `deploy/Caddyfile` while preserving the existing access-log rules. The gate waits up to 45 seconds for the single Books process to accept a connection. It pauses the client socket before connecting and forwards each stream once. A connected stream that fails is closed. The installer checks the active gate service and running Caddy route before switching releases. Use the installer from the candidate package so its HTTPS watch covers the switch. Save the installer output with the release receipt. Each probe opens a fresh TLS connection to the Books hostname on loopback. The final summary records TLS failures, response failures, and HTTP 5xx separately. A successful verification records valid TLS and HTTP responses with zero sampled upstream 5xx, a stable Caddy invocation and configuration, and the ready app's exact revision through HTTPS. The single Books process owns SQLite and can take a short time to accept requests after restart, while Caddy continues to accept TLS connections.

On a fresh host, provision the Caddy site before the first application release. Use `deploy/Caddyfile` as the initial site configuration, validate it with `caddy validate --config <candidate> --adapter caddyfile`, install it at `/etc/caddy/Caddyfile`, and run `systemctl reload caddy.service` on the running Caddy service. Wait for a valid HTTPS handshake before installing Books. Manage subsequent proxy edits separately and preserve the active access-log settings. When a migration requires blocking requests during database work, keep Caddy running and use a validated, gracefully reloaded maintenance route that returns HTTP 503 with `Retry-After`. Restore the previous route with a graceful reload when the application passes readiness.

After a release, verify HTTPS, unauthenticated rejection, an authenticated read, MCP initialization/tool discovery, process memory, backup execution, `/readyz`, and the exact `/healthz` revision. Keep synthetic validation data in a separate temporary database, never in the live Taikun books.

## Shared forwarding address

On the instance that polls the Google mailbox, set `BOOKS_SHARED_INBOX_CONFIG` to a private JSON file readable by the Books service. Set `spool` to a private writable directory under the Books data directory, `localSenders` to the explicitly allowed source addresses for that instance, and `destinations` to entries with `sender`, `origin` (the receiving instance's HTTPS origin) and `tokenFile` (an absolute path). Each sender can appear once. On each receiving instance, set `BOOKS_MAIL_ADDRESS` to the shared forwarding address and issue `node dist/server.cjs credential agent:shared-inbox submitter`. Install the key in the poller's secret storage. The key can only ingest evidence for that instance. The receiving instance can show this address with its own IMAP connection disabled.

The poller selects a destination from the message's outer sender before extracting expenses. Remote senders need an aligned Gmail authentication result. The receiver can store their evidence before company setup and runs expense extraction after setup is complete. The source retains unrecognized messages in Gmail and in the private spool as `.held` for operator review. Failed HTTPS deliveries remain `.pending` and retry without duplicating accepted attachments. Inspect the spool and destination health when diagnosing delays. Treat spool files as financial records and exclude them from shared logs and source. Keep this routing policy active on the poller during releases. Pause polling before rolling back to a release that does not support it.

## Plaid bank feed

Keep the existing Plaid Item when moving an authorized bank connection to the host. Check the institution, chosen Plaid account, and matching Books Bank account before enabling the service. For the encrypted systemd credential `books-plaid.json`, supply JSON fields `clientId`, `secret`, `accessToken`, `itemId`, `accountId`, `bankAccount`, `startDate`, and `label`. Encrypt the credential on the host, then load it through a `LoadCredentialEncrypted` drop-in for `taikun-books.service`. A replacement host needs the connection provisioned again.

After restarting Books, check Banking → For Review for the first automatic sync. Run **Sync now** and verify that a repeat pull leaves the review rows unchanged unless Plaid reports new changes. Check that the accounting ledger did not change. Remove temporary copies of the credential after the cloud connection passes these checks.

## Verified deployment — 2026-09-13 UTC

- Instance: `taikun-books-512mb`, running on `nano_3_0` in `us-east-1a`. Superseded by the resize record below.
- HTTPS endpoint: https://books.taikunai.com
- Deployed application SHA: `38d354fb6b4c8f7b102f9adda617f40760892192`. Public CI run `34787347030` passed that exact source tree.
- HTTPS health/readiness and authenticated owner reads passed; unauthenticated accounting access was rejected.
- A real MCP client initialized, listed 17 tools and read company status successfully.
- Browser sign-in reached setup with a Secure, HttpOnly session and no browser exceptions. Setup was not submitted.
- All nine foundation tests passed on the VM against isolated temporary databases. No synthetic records entered the live company database.
- The live process memory peak was 90,890,240 bytes (about 87 MiB) during the initial checks. This is initial foundation evidence, not a capacity guarantee for future financial workloads.
- The first scheduled-backup service execution succeeded. The daily timer is enabled.

Two bootstrap issues were repaired: Lightsail's POSIX launch wrapper rejected Bash's `pipefail`, and the private packaging directory mode prevented the service user from entering the release. The corrected scripts are recorded in canonical source. The deployed application bytes are unchanged from the CI-verified artifact.

The hosted owner access key remains private. No key or company database is included in source or public CI. Bank feeds and automated agent jobs remain unconfigured. Email intake through `books@taikunai.com` is connected (see the mailbox connection record). The installer keeps existing `BOOKS_IMAP_*`, `BOOKS_MAIL_ADDRESS`, and `BOOKS_INBOX_TOKEN` values in `/etc/taikun-books.env`. Do not put those values in git. The inbox timer calls `mail.poll` only when `BOOKS_INBOX_TOKEN` is set.

## Verified resize — 2026-09-14 UTC

Lightsail cannot resize in place. The host was moved by snapshot and relaunch; the application release did not change.

- Host backup run on the old instance first (`taikun-books-backup.service`, result success), then instance snapshot `books-resize-1gb-20260914-2002` from `taikun-books-512mb`.
- New instance `taikun-books-1gb` created from that snapshot on `micro_3_0` in `us-east-1a` with key pair `taikun-books` and the same Project/Owner/Environment tags. Firewall re-applied: 22 restricted to the operator IPv4, 80 and 443 open.
- Lightsail regenerates SSH host keys on relaunch. The new key was verified on two paths: a scan over the public address, and a scan over the private address run from inside the trusted old instance. Both matched before the key was recorded.
- `taikun.sqlite` on the new host hashes identically to the old host. `auth.json`, `owner.token`, backups, the 1 GB swap file and Caddy state came across in the snapshot; 40 GB disk, 909 MB usable RAM.
- Unit limits on the new host set to `--max-old-space-size=384`, `MemoryHigh=512M`, `MemoryMax=640M`, matching `deploy/taikun-books.service`; service restarted, `NRestarts=0`, readiness ok.
- Static IP `taikun-books-ip` (`54.198.90.160`) detached from the old instance and attached to the new one. DNS unchanged.
- Public checks after the move: `/healthz` 200 with revision `38d354fb6b4c8f7b102f9adda617f40760892192`, `/readyz` ready, unauthenticated contract and MCP requests 401, authenticated owner `company.status` 200 on the host.
- `taikun-books-512mb` is stopped, not deleted, as the rollback path (start it, move the static IP back). A stopped instance still bills at the bundle rate; delete it once the new host has run through a scheduled backup and a release.

The deployed application is still the foundation revision above. E1–E8 and US1 are not yet released to this host.

## Private LiteLLM on Taikun Books

On the Taikun host, provision Docker from the host package repository. As root, run
the verified release’s deploy/prepare-taikun-litellm.sh. The script uses the same
pinned image and route as the customer package and reads the current provider
key from the running Books process. The gateway binds only to loopback. It
holds the provider key and presents a separate key to Books. Keep the
root-only /etc/taikun-books-gateway directory outside accounting exports.

Verify the proxy through its readiness endpoint and a synthetic completion
before switching the app. Install a systemd drop-in for taikun-books.service
containing [Service] and EnvironmentFile=/etc/taikun-books-gateway/client.env.
Reload systemd, restart Books and verify readiness. Remove the drop-in and
restart Books to restore the original direct route if the gateway fails.
Keep Caddy untouched. Use a separate temporary company file for the receipt
test and verify the call’s workflow, tokens, and estimated cost in Model Usage.

The version 23 migration adds nullable usage columns and an index. For a
rollback to version 22, stop Books and back up the company file. Delete only
the version 23 row named model-usage from TBMigration before starting the
older binary. Keep the added columns and call records. On a later upgrade,
the migration reuses them.

## Verified release — 2026-09-14 UTC (E1–E8 and US1)

- Source: `e147cfaf363137370e70ca434dd517d2f188d31d` on `main`, public CI run `34905299455` recorded as `taikun-books-ci/gate` on that SHA. Packaged from a clean worktree of that commit; archive SHA-256 `2baee2ed1d94aafec55bce587bfeedf99be720cfe876960163ec989f5e07a78d`.
- Previous release `38d354fb6b4c8f7b102f9adda617f40760892192` stays on disk as the rollback target (`/opt/taikun-books/previous-release`).
- First attempt with `b94d811` rolled back by design: since E1 the service answers 403 `invalid_host` to a bare `127.0.0.1` readiness probe, and the installer's loop never passed. The installer now sends the public origin as `Host` (PR #15). During that attempt the new code applied service migrations v1–v3 (`TBMigration`, `TBOperationAttempt`, composite receipt keys) to the live file before rolling back; the old code then ran against the migrated file until the second install. The file was unconfigured, so no data-changing step or pre-migration copy was involved.
- Readback after the second install: `/healthz` reports the exact SHA, `/readyz` ready, unauthenticated contract and MCP 401, browser root 200, authenticated owner `company.status` 200 (still `configured: false`), MCP lists 17 tools, four admitted reports, `document.cancel` without a reason returns 400. `NRestarts=0`, `MemoryCurrent` about 52 MB under the 640 MB unit, backup timer active, `TBMigration` at version 3.
- Company configured on 2026-09-14 after the release: `6th Element Labs Inc, DBA Taikun`, fiscal year 2026-01-01 to 2026-12-31, bank ledger account `SVB Checking` under Bank Accounts. The United States chart was created (58 accounts; no Debtors or Creditors). `Owner Contributions` arrives with the banking release. A verified backup was taken immediately after setup. The bank label is a ledger account only, not a bank connection.

## Verified release — 2026-09-14 UTC (banking and YE1)

- Source: `9b499fee472f20dfad10c3529cb0c20455610126` on `main` (`Merge pull request #20`). Packaged from a clean worktree of that commit; archive SHA-256 `9a83f5f921189b9d2f5aa881fa906c5ec2ace745400e798dce6300314827278e`. The source tree is `013ab8a51b4813bfb7aefd54e49b6799471fd061`, the same tree public CI run `34907071330` verified on `43dd8f0`.
- Previous release `e147cfaf363137370e70ca434dd517d2f188d31d` stays on disk as the rollback target (`/opt/taikun-books/previous-release`). The installer wrote a verified accounting backup before the switch.
- Readback: `/healthz` reports the exact SHA, `/readyz` ready, HTTPS root 200, unauthenticated `company.status` 403, authenticated owner `company.status` 200 with `configured: true`. MCP lists 26 tools including `books_period_year_end` and the eight `books_bank_*` tools. `NRestarts=0`, `MemoryCurrent` about 55 MB under the 640 MB unit, backup timer active. `TBMigration` is at versions 1–6. `TBBankLine`, `TBBankReconcile`, and `TBYearEnd` exist and hold no rows.
- No synthetic bank import, match, add, reconcile, or year-end close was written into the live company file.

## Verified release — 2026-09-15 UTC (documents and email, D1)

- Source: `dbee99810eccf6fd56bae0aea99bb3cf7ee96929` on `main` (`Merge pull request #22`), tree `b0ce7f1abbab9cccb02b338e3e19f844c7fa2c60`. Public CI run `34936109809` verified that exact tree on branch head `96ebd44` and is recorded as `taikun-books-ci/gate`. Archive SHA-256 `eee5de8632d491b2038896107cc8a5a7707345f7b850b832276f94cda2def537`.
- Previous release `82d4d2f4f20454cd02204de255ebd7cd8f082081` stays on disk as the rollback target. The installer wrote a verified accounting backup before the switch.
- Readback: `/healthz` reports the exact SHA over HTTPS, `/readyz` ready, unauthenticated `company.status` 403, authenticated owner `company.status` 200 with `configured: true` and `emailIntake: not_connected`. `connections.status` path `email` is `not_configured`. MCP lists 33 tools including `books_mail_poll`, `books_mail_list`, and the five `books_evidence_*` tools. `NRestarts=0`, `MemoryCurrent` about 57 MB. `TBMigration` is at versions 1–7. `TBMailMessage`, `TBEvidence`, and `TBEvidenceLink` exist and hold no rows.
- One owner `mail.poll` probe ran after the release. It returned `disabled: true` and wrote one receipt and one audit row. It wrote no mail, evidence, or accounting rows.
- Two installer gaps were found and fixed during this release. First, the installer that ran came from the previous `current` symlink, so it did not know the new inbox units; `taikun-books-inbox.service` and `.timer` were installed by hand from the new release directory and the timer is enabled and active. Later releases run the new installer, which installs those units and keeps `BOOKS_IMAP_*`, `BOOKS_MAIL_ADDRESS`, and `BOOKS_INBOX_TOKEN` in `/etc/taikun-books.env`. Second, `deploy/poll-inbox.sh` tried to read `/etc/taikun-books.env` as the service user; systemd already loads that file. The corrected script was installed on the host and is in canonical source.
- IMAP was not configured at release time. See the mailbox connection record below.

## Verified mailbox connection — 2026-09-15 UTC (books@ intake live)

- Google Workspace: `books@taikunai.com` added as an alternate email (alias) on the `atlas@taikunai.com` user. `atlas@` already carried the `invite@` alias.
- Gmail on `atlas@`: filter `deliveredto:books@taikunai.com` → apply label `Books`, never send to Spam. The `Books` label was created by the filter and is visible over IMAP as folder `Books`.
- `atlas@` had no 2-Step Verification, so Google refused app passwords. 2-Step Verification was turned on with an authenticator (TOTP) second step, ten backup codes were generated, and an app password named `taikun-books IMAP` was created. The TOTP secret, the backup codes, and the app password are stored in the operator's macOS Keychain under account `atlas@taikunai.com` (three items). None of them are in git.
- Host: `BOOKS_IMAP_HOST`, `BOOKS_IMAP_USER`, `BOOKS_IMAP_PASSWORD`, `BOOKS_IMAP_FOLDER=Books`, and `BOOKS_MAIL_ADDRESS` were appended to `/etc/taikun-books.env` (a timestamped `.bak` copy was kept) and `taikun-books.service` restarted. `/readyz` ready after restart.
- Readback: `mail.poll` by `system:inbox` returns `disabled: false`. A self-send from `atlas@` to `books@` did not count: Gmail keeps a self-send to an own alias in Sent only and the filter does not run, so that path can never be used as a test. A real message from `steve@taikunai.com` to `books@taikunai.com` was delivered with `Delivered-To: books@taikunai.com`, labelled `Books`, fetched by the in-process poller within one interval, and stored as one `TBMailMessage` row with sender, subject, and extracted text. `mail.list` returns it.
- Gap found and fixed from that readback: the RFC 822 parser appended the raw `text/html` alternative after the plain text. The parser now keeps only the `text/plain` part of `multipart/alternative` and converts HTML to text when HTML is the only body. Covered by a unit test. This fix is in source after the mailbox went live; the host still runs the release above until the next install.
- Both pollers now run: the in-process timer in `taikun-books.service` and the `taikun-books-inbox.timer` every 5 minutes. Both are idempotent on `Message-ID`, so a double fetch cannot store a message twice.

## Verified release — 2026-09-15 UTC (inbox timer gate and mail text fix)

- Source: `e30c1f849e1d6f37981e96c8da94f7d8eb0790b4` on `main` (`Merge pull request #24`). Public CI run `34941768336` verified branch head `9229c16` and is recorded as `taikun-books-ci/gate`. Archive SHA-256 `52c080053414218923175355f493e9a4fd4b1f248b4c21474aac13a771b118b3`.
- Previous release `0d2abb8abd911a34e93cf5ac4bb849866e832a01` stays on disk as the rollback target. The installer wrote a verified accounting backup before the switch. This install ran the new installer from `current`, so the inbox units and the `BOOKS_IMAP_*` values were kept without manual steps.
- Readback: `/healthz` reports the exact SHA over HTTPS, `/readyz` ready, `NRestarts=0`, `MemoryCurrent` about 51 MB, `taikun-books.service`, `taikun-books-inbox.timer`, and `taikun-books-backup.timer` active. `taikun-books-inbox.service` run by hand after the install returned `disabled: false` (the timer gate passes now that IMAP is configured). `mail.list` still returns the one stored message from the mailbox readback; its `extractedText` keeps the pre-fix form because stored rows are not re-parsed. MCP lists 33 tools.
- The live company file holds one `TBMailMessage` row: the real readback message from `steve@taikunai.com`. No evidence file, link, or accounting row was written by this release or its checks.

## Verified ledger load — 2026-09-15 UTC (shareholder advances 2023–2026, L1)

The first real accounting data in the live company. Spec: `docs/superpowers/specs/2026-09-16-taikun-books-shareholder-advances-design.md`.

- Source: `Taikun/Finance/Accounting/Taikun_Books_Shareholder_Loan.xlsx`, sheet `Transactions`, exported by `export-shareholder-advances.py` (kept beside the workbook, not in git) to `shareholder-advances-2023-2026.csv`. One workbook row was dropped as a manifest error: `Model Rocket invoice #1373`, $9,570.00, 2024-09-09, listed twice against one QuickBooks Payments confirmation. Result: 1,456 rows, 2023-03-05 to 2026-09-11, $531,746.40. The draft note's Schedule A ($541,316.40) must be corrected to this figure before signing.
- Credential: `agent:bookkeeper` (`bookkeeper`, agent) created on the host with `node dist/server.cjs credential`. The token lives in the operator's macOS Keychain (`taikun-books-agent-bookkeeper`) and on the host at `/var/lib/taikun-books/agent-.bookkeeper.token`. It is not in git.
- Accounts added through `document.create` (`Account`): `Shareholder Loan – S. Ridder` (Long-term Liabilities), `Cloud Hosting`, `Software & Subscriptions`, `Telecom & Internet`, `Marketing & Design`, `Other Operating Expense` (Operating Expenses). Existing accounts took the rest: `Contractors`, `Travel`, `Meals and Entertainment`, `Insurance`, `Legal and Professional`, `Office Expenses`, `Bank Fees`.
- Posting: `node dist/server.cjs import-journal --file <csv> --url https://books.taikunai.com` run from the operator machine against the public HTTPS endpoint (release `e30c1f8` serves the operations; the subcommand is client code). One probe row first (`JV-1001`, dated 2023-03-05, read back posted), then the full file. 28 minutes, about 2.4 s per entry over HTTPS. Final line: `rows=1456 posted=1455 replayed=1 failed=0`. Entries `JV-1001` to `JV-2456`. Idempotency keys are `jcsv-<sha256 of row|occurrence>`; a re-run replays and posts nothing.
- Evidence: the note draft (`.docx`, sha256 `5c1d6e0c…`), the workbook (`.xlsx`, `8306973d…`) and the CSV (`9dc58a65…`) were ingested with `evidence.ingest` and attached to `JV-1001` with `evidence.attach`.
- Readback as `agent:bookkeeper`: `company.status` Journals = 1,456. `TrialBalance` 2023-01-01 to 2026-09-14: `Shareholder Loan – S. Ridder` credit 531,746.40; `Contractors` 363,670.85; `Travel` 58,035.97; `Software & Subscriptions` 31,000.78; `Telecom & Internet` 27,419.99; `Insurance` 23,255.42; `Other Operating Expense` 8,483.85; `Cloud Hosting` 8,072.19; `Meals and Entertainment` 6,068.50; `Legal and Professional` 1,989.00; `Office Expenses` 1,535.95; `Bank Fees` 1,490.00; `Marketing & Design` 723.90. Every figure equals the CSV to the cent.
- Defect found by the readback: the inherited `BalanceSheet` showed the loan at $182,098.53 on 2026-09-14. It reported the movement inside each period column and dropped every entry before the first column. A balance sheet is a position at a date. Fixed in `reports/BalanceSheet/BalanceSheet.ts` (load all history to the report end; carry each entry into every later column) with a test in `server/tests/l1-journal-import.test.ts`. The fix reaches the host with the next release; until then the hosted balance sheet is wrong for multi-year data and the trial balance is the correct read.
- Not booked: interest (the note is unsigned and has no rate; the September 2026 mid-term AFR is 4.49%, Rev. Rul. 2026-17), the 45 under-review charges, cash the founder wired into SVB, open vendor bills. The balance sheet also does not show unclosed net income in equity until the year-end close posts it; that is the inherited design, recorded under YE1.

## Verified release — 2026-09-15 UTC (import-journal and cumulative balance sheet)

- Source: `6496e381d393df7fc1aa94d3ddd673cfc1aafbe1` on `main` (`Merge pull request #26`). Public CI run `35012346400` verified branch head `08c8fba` and is recorded as `taikun-books-ci/gate`. Archive SHA-256 `05b6244907921e3f31932337992f297c0280e35c1949a819d4aca18ec985057f`.
- Previous release `e30c1f849e1d6f37981e96c8da94f7d8eb0790b4` stays on disk as the rollback target. The installer wrote a verified accounting backup (`taikun-2026-09-15T19-19-20-159Z.sqlite`) before the switch; that backup holds the 1,456 imported entries.
- Readback: `/healthz` reports the exact SHA over HTTPS, `/readyz` ready, `NRestarts=0`, `MemoryCurrent` about 86 MB after the restart, `taikun-books.service`, `taikun-books-inbox.timer`, and `taikun-books-backup.timer` active. `company.status` Journals = 1,456.
- Balance sheet readback as `agent:bookkeeper`, `Until Date` 2026-09-14: `Shareholder Loan – S. Ridder` $531,746.40 in the single-column form, and $531,746.40 / $349,647.87 / $56,101.71 / $8,427.16 at 2026, 2025, 2024, and 2023 period ends in the four-column form. Before this release the same report showed $182,098.53. The host now also carries `node dist/server.cjs import-journal` for future journal loads run from the VM.

## Verified release — 2026-09-16 UTC (users and logins, U1)

- Source: `c4eb77a16e94becb731528fefa655d152babe957` on `main` (`Merge pull request #31`), tree `b3c65fe930ec742451bb1aea79906a886c0e679d`. Public CI run `35068144007` verified that exact SHA and is recorded as `taikun-books-ci/gate`. Archive SHA-256 `a82271b5f1106d02f96022aca7890100cd5394bd94edd501a4240ad49a952514`.
- Previous release `6496e381d393df7fc1aa94d3ddd673cfc1aafbe1` stays on disk as the rollback target. The installer wrote a verified accounting backup (`taikun-2026-09-16T07-26-16-401Z.sqlite`) before the switch.
- Readback: `/healthz` reports the exact SHA over HTTPS, `/readyz` ready, `NRestarts=0`, `MemoryCurrent` about 84 MB, `taikun-books.service`, `taikun-books-inbox.timer`, and `taikun-books-backup.timer` active. Unauthenticated `company.status` is 401. Migrated `agent:bookkeeper` still returns `company.status` 200 with Journals = 1,456.
- Owner password was set on the host after migrate. Browser sign-in with username `owner` reached the workspace (Journals 1,456). Settings shows My account and Users. A synthetic submitter `probe` was invited, accepted, received 403 on journal and report list, then disabled; that session then returned 401. The owner password is in the operator Keychain as `taikun-books-owner`. It is not in git.
- Schema on the live file is now v8 (`TBUser`, `TBInvitation`, `TBUserToken`). No ledger rows were posted by this release.

## Verified release — 2026-09-16 UTC (user groups and Total login, U2)

- Source: `f2cd0101198ce392edbbefe77d45127f74c74973` on `main` (`Merge pull request #33`), tree `443fc789a23d4a0e059fa99cca49232eea5f61f9`. Public CI run `35153365260` verified feature SHA `d98f8d006317a137a7ad64f23e3b0f7a00baf430` (same tree) and is recorded as `taikun-books-ci/gate`. Archive SHA-256 `cdab2cec5d63ae8c5c86acfb97015d418a554c9f294ae03fa2f513f262717d77`.
- Previous release `c4eb77a16e94becb731528fefa655d152babe957` stays on disk as the rollback target. The installer wrote a verified accounting backup (`taikun-2026-09-16T21-41-53-752Z.sqlite`) before the switch.
- Readback: `/healthz` reports the exact SHA over HTTPS, `/readyz` ready, `NRestarts=0`, `MemoryCurrent` about 91 MB, `taikun-books.service`, `taikun-books-inbox.timer`, and `taikun-books-backup.timer` active. Unauthenticated `company.status` is 401.
- Browser root shows Total-style Sign in and Sign up (no Microsoft SSO). Owner sign-in with identity `owner` reached the workspace. Settings Users is now User Management with New User. Owner `me.get` returns `groups: ["admin"]` and a `lastLogin`. `user.list` returns owner plus the disabled U1 probe user (`receipts`).
- The owner email field is empty. Type `owner` in Email address. The password is the existing Keychain item `taikun-books-owner`. It is not in git.
- Schema on the live file is now v9 (`groups` and `lastLogin` on `TBUser`). No ledger rows were posted by this release. `company.status` Journals = 1,458 (`JV-2457` and `JV-2458` were posted by `agent:bookkeeper` after U1 and before this install).

## Verified release — 2026-09-26 UTC (password reset)

- Source: `a9e6c53f9a5e1eabecf54941ca11ab219fcef07b` on `main` (`Merge pull request #35`). Public CI run `36217983569` verified that exact SHA and is recorded as `taikun-books-ci/gate`. Archive SHA-256 `a4ec8d7a99159b7f82f6cd22205b8d4a8cb830e7898bafccf3cd275886887041`.
- Previous release `f2cd0101198ce392edbbefe77d45127f74c74973` stays on disk as the rollback target. The installer wrote a verified accounting backup (`taikun-2026-09-26T04-35-53-784Z.sqlite`) before the switch. That backup was left in place.
- Readback from the public internet: `/healthz` reports the exact SHA, `/readyz` is ready, and unauthenticated `company.status` is 401. The sign-in page shows "I forgot password", and `#forgot` shows the email form. `NRestarts=0`. `MemoryCurrent` is about 52 MB after the service restart for the password write. `taikun-books.service`, `taikun-books-inbox.timer`, and `taikun-books-backup.timer` are active.
- Schema on the live file is now v10 (`password-reset`). No ledger rows were posted by this release or its checks.
- After that health readback, the password was set on the existing active user `steve` (`steve@taikunai.com`, admin). The owner row still has an empty email. No second admin was created. Browser sign-in with that email reached the existing workspace, then signed out. No company setup, journal, payment, or bank line was submitted. The password is not in git.

## Verified release — 2026-09-26 UTC (receipt drafts)

- Source: `f1fb70e224613f88923f10aa4472416a41a89db0` on `main` (`Merge pull request #36`), tree `c6954aa30a7fd5a209c947f668e677ce609b207b`. Public CI run `36236859552` verified that exact SHA and is recorded as `taikun-books-ci/gate`. Archive SHA-256 `e4a4622d78c776c2ae29cc48d8af87b12d88bdea239313d0ef4824908f75e685`.
- Previous release `a9e6c53f9a5e1eabecf54941ca11ab219fcef07b` stays on disk as the rollback target. The installer wrote a verified accounting backup (`taikun-2026-09-26T10-53-02-751Z.sqlite`) before the switch. That backup was left in place.
- Readback from the public internet: `/healthz` reports the exact SHA, `/readyz` is ready, and unauthenticated `company.status` is 401. `NRestarts=0`. `MemoryCurrent` is about 96 MB. `taikun-books.service`, `taikun-books-inbox.timer`, and `taikun-books-backup.timer` are active.
- Schema on the live file is now v11 (`expense-drafts`). Sign-in as `steve@taikunai.com` opened `#receipts`. The page listed 6 stored mail rows as drafts. Each status is `needs_fix`. No Accept was clicked. Journal count stayed 1,459. No ledger row was posted by this release or its checks.

## Verified release — 2026-09-26 UTC (receipt attachment reading)

- Source: `0c0a07ea7fd7aa8d1a342383982dac0386a35ba6` on `main` (`Merge pull request #38`), tree `b799e544554bf13603637ebd4bc9cd5223a3d078`. Public CI run `36275319043` verified that exact SHA and is recorded as `taikun-books-ci/gate`. Archive SHA-256 `86f588981d88b58dba1c5f92c8d11de776fa5ce3c07053b3371bb5c220757af7`.
- Previous release `f1fb70e224613f88923f10aa4472416a41a89db0` stays on disk as the rollback target. The installer wrote a verified accounting backup (`taikun-2026-09-26T22-14-36-995Z.sqlite`) before the switch. That backup was left in place.
- Readback from the public internet: `/healthz` reports the exact SHA and `/readyz` is ready. `NRestarts=0`. `MemoryCurrent` is about 91 MB. `taikun-books.service` is active.
- After that health readback, the Books OpenAI key was written to `/etc/taikun-books.env` as `BOOKS_LLM_API_KEY`, with `BOOKS_LLM_BASE_URL` and `BOOKS_LLM_MODEL=gpt-4o`. The key is not in git. `expense.draft.extract` re-read the 6 stored drafts. Five came back `extracted`. The old smoke-test message stayed `needs_fix`. Six `TBLlmCall` rows were written. No Accept was clicked. Journal count stayed 1,459.

## Verified release — 2026-09-27 UTC (GPT-6 Luna)

- Source: `08482fa443d2057b5667e6f789ba5c23a956be3e` on `main` (`Merge pull request #40`). Public CI run `36288541874` verified that exact SHA and is recorded as `taikun-books-ci/gate`. Archive SHA-256 `e82091e8bc3a82df22844dc89a89140182ded2b4fc17a2cd02e0ce36b351d18e`.
- Previous release `0c0a07ea7fd7aa8d1a342383982dac0386a35ba6` stays on disk as the rollback target. The installer wrote a verified accounting backup (`taikun-2026-09-27T02-31-37-764Z.sqlite`) before the switch. That backup was left in place.
- Readback from the public internet: `/healthz` reports the exact SHA and `/readyz` is ready.
- `BOOKS_LLM_MODEL` is `gpt-6-luna`. Each receipt call sets `reasoning_effort` to `none`. The API key was kept. It is not in git. No draft was re-read. No journal was posted by that release. Five receipts were Accepted on that process after this note, and are recorded in the next section.

## Verified release — 2026-09-27 UTC (receipts credit the founder loan)

- Source: `06fad0f063e212df2ac09d7cd33581728debef38` on `main` (`Merge pull request #42`), tree `4f6eff5dd1f427a9a763f53f9c2f461d4cd03a51`. Public CI run `36289014553` verified that exact SHA and is recorded as `taikun-books-ci/gate`. Archive SHA-256 `12f6764def6c731c745d3b5d49b725baa69e252513c979884bc5be067fca90c4`.
- Previous release `08482fa443d2057b5667e6f789ba5c23a956be3e` stays on disk as the rollback target. The installer wrote a verified accounting backup (`taikun-2026-09-27T02-41-38-097Z.sqlite`) before the switch. That backup was left in place. It already holds the five journals below. Those journals were posted on the previous process before this install.
- Readback from the public internet: `/healthz` reports the exact SHA, `/readyz` is ready, and unauthenticated `company.status` is 401. `NRestarts=0`. `MemoryCurrent` is about 91 MB. `taikun-books.service`, `taikun-books-inbox.timer`, and `taikun-books-backup.timer` are active.
- `BOOKS_LLM_MODEL` is still `gpt-6-luna`. The API key was kept. It is not in git. This install posted no journal. Journal count stayed 1,464. The loan credit stayed 533,673.38.
- The five Accepts, all on release `08482fa`, each credit `Shareholder Loan – S. Ridder`. Journal count moved from 1,459 to 1,464. The loan credit moved from 532,154.53 to 533,673.38.
  - `JV-2460` Amazon, 2026-09-01, 547.83, debit `Cloud Hosting`. Remark: Cloud services.
  - `JV-2461` Anthropic, PBC, 2026-09-16, 200.00, debit `Software & Subscriptions`. Remark: Max plan - 20x Sep 15 Oct 15, 2026.
  - `JV-2462` GitHub, Inc., 2026-09-17, 8.13, debit `Software & Subscriptions`. Remark: GitHub Enterprise - month. The draft said company. It was set to personal before Accept, so the credit is the loan.
  - `JV-2463` AT&T, 2026-09-20, 752.89, debit `Telecom & Internet`. Remark: Monthly wireless bill.
  - `JV-2464` TypeSafe AI, 2026-09-25, 10.00, debit `Software & Subscriptions`. Remark: TypeSafe Credit Refill.
- The smoke-test draft `Test Vendor` (12.34) stayed `needs_fix`. It was not posted.
- From this release, every new receipt is personal until a company card or a bank feed exists. Accept credits `Shareholder Loan – S. Ridder`. Recording that credit is not a bank payment.

