# E8 handoff — engine increment E1–E8

This increment hardens the existing Taikun Books service. It does not start banking, documents, QBO export, or year-end close. Implementation is not deployment.

## Reproduce

```sh
npm run check
git diff --check
node scripts/taikun/handoff.mjs
```

`collectHandoff()` prints the exact `sourceSha` and `sourceTree` of the current `HEAD`. Do not copy a SHA from an older note.

## Contract

The public surface stays 17 actions and four reports: General Ledger, Trial Balance, Profit and Loss, and Balance Sheet.

HTTP remains `POST /api/v1/operations/<action>`. MCP tools remain `books_` plus dots turned into underscores. Writes need `idempotencyKey`. `document.cancel` needs a `reason` of 3 to 500 characters. A payload without that field returns 400. Tabler and MCP follow the server.

## Resource use

The resource fixture does not fit the original 512 MB host. Run under the production heap flag, the 1,000-journal fixture peaks at about 375 MB RSS and 160 MB heap; the deployed unit allows 320 MB RSS (`MemoryMax=320M`) and 192 MB heap. The RSS overrun would be throttled at `MemoryHigh` and killed at `MemoryMax`.

Decision: raise the budget, not trim the fixture. `deploy/taikun-books.service` now sets `--max-old-space-size=384`, `MemoryHigh=512M`, and `MemoryMax=640M`. The live host was resized to the 1 GB `micro_3_0` bundle and its unit updated on 2026-09-14; see the resize record in `docs/HOSTING.md`. The application revision on that host is unchanged.

`scripts/taikun/handoff.mjs` reads the limits from the unit file. The E8 test runs the fixture in a child process under the unit's `--max-old-space-size` and asserts peak heap below that flag and peak RSS below `MemoryMax`, then prints `e8ResourceUseUnderUnitLimits` in the `npm run check` log. The 32-slot queue check lives in `server/tests/e2-recovery.test.ts`. The fixture also asserts 200 parties, a 200-child journal document, 1,000 two-line journals, and 2,006 ledger rows. Same-account child lines on that 200-row write combine when they post.

Measured on the development machine, 2026-09-15:

| Metric | Value | Limit |
| --- | --- | --- |
| peak RSS | ≈375 MB | 640 MB |
| peak heap | ≈160 MB | 384 MB |
| fixture | ≈16 s | 180 s |

## Schema notes

Service schema version is the shared value in `scripts/taikun/service-schema-version.json` (currently 8). Receipts use a composite actor plus idempotency key. Receipts do not expire. Schema v8 adds named users, invitations, and per-user tokens.

## Package notes

| Package | Change |
| --- | --- |
| E1 | Role-specific discovery, shared errors, server-owned execution context |
| E2 | One owner lock, queue of 32 waiting jobs, crash and cache recovery |
| E3 | Versioned migrations and composite receipt keys |
| E4 | Cancel reason, strict dates, attempt versus committed audit |
| E5 | Atomic credentials and queued revalidation |
| E6 | Read purity, report filters, independent US-chart fixtures |
| E7 | Backup, restore, and release preflight |
| E8 | This handoff and resource-use evidence |

## Honest remaining gaps

- YE1: year-end close is deployed. A live close is not posted.
- US2: a live file that still uses old chart names is not rebuilt here.
- banking: file import, Match, Add, Exclude, and Reconcile are deployed. Live gateway, Auto-Add, and a real SVB import are not started.
- documents: evidence store and inbound poll are deployed as `dbee998`, and `books@taikunai.com` intake is live over IMAP (2026-09-15). LLM extraction and ledger post from mail are out. Implementation is not deployment.
- qbo: QuickBooks Online export is out of this increment.
- deploy: released as `dbee998` on 2026-09-15 with backup, rollback target, and readback recorded in `docs/HOSTING.md`. Implementation is not deployment: any later revision repeats that named release step.
- off-host-backup: local SQLite copies are not protection against loss of the VM.
- shareholder-note: founder-paid advances 2023 to 2026-09-11 are posted as 1,456 journal entries against `Shareholder Loan – S. Ridder` (531,746.40) on 2026-09-16 through `import-journal` (see `docs/HOSTING.md`). The promissory note is a draft: Schedule A must be corrected to that figure, a rate not below the September 2026 mid-term AFR (4.49%) set, and interest is not accrued until it is signed.
- cash-flow and aged-ar-ap: those reports are not admitted.

## Next workstreams

The next product layer after this increment is documents and email. Do not treat a green `npm run check` or a healthy VM as a complete bookkeeping certification.
