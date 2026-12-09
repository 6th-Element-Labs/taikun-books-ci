# Taikun Books Banking Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship QuickBooks-quality Bank Feed and statement Reconcile on the existing Taikun Books engine, callable by humans and agents on HTTP and MCP.

**Architecture:** Keep one company file and the 17 existing actions. Add `bank.*` operations that store `TBBankLine` / `TBBankReconcile` in SQLite. Import never posts. Match links an existing submitted Payment or Journal. Add creates and submits a document in the same transaction. Reconcile finishes only when the statement difference is `0.00`. Tabler is a thin client of the same operations.

**Tech Stack:** Node 22, TypeScript, Express, MCP Streamable HTTP, Knex/better-sqlite3, Frappe Books `Payment` / `JournalEntry`, Tabler, `npm run check`.

## Global Constraints

- Product bar: agentic QuickBooks. As good as QuickBooks Online at this job. Do not ask what the product is.
- Spec: `docs/specs/2026-09-14-taikun-books-banking-design.md`.
- One `taikun.sqlite`, Express, MCP `books_` + dots to underscores, Tabler thin client, no new per-page CSS.
- Recording a payment is not a bank payment. Add writes books only.
- Synthetic isolated databases only. No live SVB file, no gateway, no Auto-Add rules, no deploy.
- Writes need `idempotencyKey` (`^[a-zA-Z0-9_.:-]{8,128}$`). Exclude / include / match-override need `reason` (3–500).
- `bank.list` and `bank.suggest` are reads: no accounting, audit-committed, or receipt writes (E6).
- Receipts stay composite actor + idempotencyKey. Bank lines do not expire.
- `SERVICE_SCHEMA_VERSION` lives only in `scripts/taikun/service-schema-version.json`.
- Inherited `Payment` requires `party`. Pay `paymentAccount` is Payable-only and Receive `account` is Receivable-only. Expense, income, equity, and bank-to-bank Add use `JournalEntry`. Use `Payment` only for Party AR/AP, and leave its `for` (`PaymentFor`) rows empty: invoice application is out of this increment (spec §12).
- Money never passes through a JavaScript `Number`. Parse file amounts to integer cents from the string; compare and sum in cents; format back to a two-decimal string.
- Inherited tests stay 13 files / 489 assertions. Gate: `npm run check` and `git diff --check`. Browser tasks also run `BOOKS_BROWSER_CHANNEL=chrome npm run test:browser`.
- Work in `/Users/steveridder/Library/CloudStorage/Dropbox/Git/taikun-books` on `feat/banking-spec` (or a child branch). Do not commit ActionEngine files.
- Implementation is not deployment.

## File map

| File | Responsibility |
| --- | --- |
| `server/engine/bank-parse.ts` | CSV/OFX parse and `sourceFingerprint` |
| `server/engine/bank.ts` | Bank table helpers, import, list, suggest, match, add, exclude, include, reconcile, cancel-add reset |
| `server/engine/migrations.ts` | v4 `TBBankLine`, v5 `TBBankReconcile` |
| `scripts/taikun/service-schema-version.json` | `{ "version": 5 }` after B3 (set to 4 in Task 2, 5 in Task 7) |
| `server/contracts.ts` | New actions, payloads, `writeActions`, `adminActions` |
| `server/engine/service.ts` | Dispatch `bank.*`; `connections.status` counts; cancel-add hook |
| `server/mcp.ts` | Tool descriptions for `bank.*` |
| `scripts/taikun/handoff.mjs` | Action list must match `contracts.actions` |
| `fixtures/verified/us.json`, `fixtures/verified/standardCOA.json`, `src/setup/standardCOA.ts` | `Owner Contributions` |
| `web/index.html`, `web/app.js` | `#bank`, `#reconcile` thin pages |
| `scripts/taikun/browser-check.mjs` | Click Bank and Reconcile |
| `server/tests/b1-bank-import.test.ts` | B1 |
| `server/tests/b2-bank-accept.test.ts` | B2 |
| `server/tests/b3-bank-reconcile.test.ts` | B3 |
| `docs/BUILD-PLAN.md` | Banking row after B3 |

---

### Task 1: CSV/OFX parse and fingerprints

**Files:**
- Create: `server/engine/bank-parse.ts`
- Test: `server/tests/b1-bank-import.test.ts` (parse tests only in this task)

**Interfaces:**
- Consumes: none
- Produces:

```ts
export type BankFormat = 'csv' | 'ofx';
export type ParsedBankLine = {
  date: string; // YYYY-MM-DD
  amount: string; // signed, two decimals, expense negative, never "-0.00"
  payee: string;
  memo: string;
  fitId: string;
  raw: string; // date|amount|payee|memo|fitid
  ordinal: number; // 1-based count of this exact raw row within the file
};
export function parseBankFile(format: BankFormat, content: string): ParsedBankLine[];
export function fingerprint(
  bankAccount: string,
  line: Pick<ParsedBankLine, 'date' | 'amount' | 'fitId' | 'raw' | 'ordinal'>,
): string;
```

Rules (spec §5 and §7):

- CSV is RFC 4180: quoted fields, embedded commas, embedded newlines inside quotes, and doubled quotes. A ragged row (column count differs from the header) refuses the whole file.
- Amount: optional `$`, thousands commas, leading `+`/`-`, or parentheses for negative. At most two decimals. Parsed to integer cents with string arithmetic; formatted back as `-40.00`. Zero is refused. No `Number()` on the value.
- Fingerprint: `sha256(bankAccount \n date \n amount \n fitId)` when `fitId` is present, else `sha256(bankAccount \n date \n amount \n raw#ordinal)`. Two identical rows in one file are two events; re-importing that file replays both.

- [ ] **Step 1: Write the failing parse tests**

Create `server/tests/b1-bank-import.test.ts`:

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { fingerprint, parseBankFile } from '../engine/bank-parse';

const csv = `date,amount,payee,memo,fitid
2026-03-02,-40.00,Staples,Paper,fit-1
03/03/2026,"$1,250.00","Acme, Inc","Invoice ""42""",fit-2
2026-03-04,(12.5),Parking,,
`;

const ofx = `OFXHEADER:100
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260302120000
<TRNAMT>-40.00
<FITID>fit-1
<NAME>Staples
<MEMO>Paper
</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

test('csv honors quoted fields and parses money as two-decimal strings', () => {
  const rows = parseBankFile('csv', csv);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    date: '2026-03-02',
    amount: '-40.00',
    payee: 'Staples',
    memo: 'Paper',
    fitId: 'fit-1',
    raw: '2026-03-02|-40.00|Staples|Paper|fit-1',
    ordinal: 1,
  });
  assert.equal(rows[1].date, '2026-03-03');
  assert.equal(rows[1].amount, '1250.00');
  assert.equal(rows[1].payee, 'Acme, Inc');
  assert.equal(rows[1].memo, 'Invoice "42"');
  assert.equal(rows[2].amount, '-12.50');
  assert.equal(rows[2].fitId, '');
});

test('ofx parses the same line as csv', () => {
  const ofxRows = parseBankFile('ofx', ofx);
  assert.equal(ofxRows.length, 1);
  assert.equal(ofxRows[0].fitId, 'fit-1');
  assert.equal(ofxRows[0].amount, '-40.00');
  assert.equal(ofxRows[0].date, '2026-03-02');
  assert.equal(ofxRows[0].payee, 'Staples');
});

test('the same account, date, amount and FITID share one fingerprint', () => {
  const line = parseBankFile('csv', csv)[0];
  assert.equal(fingerprint('Test Bank', line), fingerprint('Test Bank', { ...line }));
  assert.notEqual(fingerprint('Test Bank', line), fingerprint('Other Bank', line));
  assert.equal(
    fingerprint('Test Bank', line),
    fingerprint('Test Bank', parseBankFile('ofx', ofx)[0]),
    'csv and ofx rows for the same FITID are the same bank event',
  );
});

test('identical rows without a FITID are distinct within a file and replay across files', () => {
  const file = 'date,amount,payee\n2026-03-05,-5.00,Coffee\n2026-03-05,-5.00,Coffee\n';
  const rows = parseBankFile('csv', file);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].ordinal, 1);
  assert.equal(rows[1].ordinal, 2);
  assert.notEqual(fingerprint('Test Bank', rows[0]), fingerprint('Test Bank', rows[1]));
  const again = parseBankFile('csv', file);
  assert.equal(fingerprint('Test Bank', again[1]), fingerprint('Test Bank', rows[1]));
});

test('a csv without date or amount is refused', () => {
  assert.throws(() => parseBankFile('csv', 'payee\nStaples\n'), /date|amount/i);
});

test('a bad row refuses the whole file', () => {
  assert.throws(
    () => parseBankFile('csv', 'date,amount\n2026-03-02,-40.00\nnot-a-date,1.00\n'),
    /date/i,
  );
  assert.throws(() => parseBankFile('csv', 'date,amount\n2026-03-02,1.005\n'), /amount/i);
  assert.throws(() => parseBankFile('csv', 'date,amount\n2026-03-02,0.00\n'), /amount/i);
  assert.throws(
    () => parseBankFile('csv', 'date,amount,payee\n2026-03-02,-1.00\n'),
    /column|ragged/i,
  );
  assert.throws(() => parseBankFile('csv', 'date,amount\n2026-03-02,"unterminated\n'), /quote/i);
});
```

- [ ] **Step 2: Run the parse tests and confirm they fail**

Run: `npm run build && node --test dist/tests/b1-bank-import.test.cjs`

Expected: FAIL — `Cannot find module` or `parseBankFile is not a function`.

- [ ] **Step 3: Implement parse and fingerprint**

Create `server/engine/bank-parse.ts`:

```ts
import { createHash } from 'node:crypto';
import { DateTime } from 'luxon';
import { AppError } from '../contracts';

export type BankFormat = 'csv' | 'ofx';
export type ParsedBankLine = {
  date: string;
  amount: string;
  payee: string;
  memo: string;
  fitId: string;
  raw: string;
  ordinal: number;
};

const invalid = (message: string) => new AppError(400, 'invalid_import', message);

/** Signed two-decimal string from a bank amount. String arithmetic only; no Number(). */
export function canonicalAmount(value: string): string {
  let text = value.trim().replace(/[$,\s]/g, '');
  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }
  const match = text.match(/^([+-])?(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) throw invalid(`Invalid amount ${value}`);
  if (match[1] === '-') negative = !negative;
  const whole = match[2].replace(/^0+(?=\d)/, '');
  const cents = (match[3] || '').padEnd(2, '0');
  if (/^0*$/.test(whole + cents)) throw invalid(`Zero amount ${value}`);
  return `${negative ? '-' : ''}${whole}.${cents}`;
}

function isoDate(value: string) {
  const raw = value.trim();
  const iso = DateTime.fromISO(raw, { zone: 'utc' });
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw) && iso.isValid) return raw;
  const us = DateTime.fromFormat(raw, 'M/d/yyyy', { zone: 'utc' });
  if (us.isValid) return us.toISODate() as string;
  const ofx = DateTime.fromFormat(raw.slice(0, 8), 'yyyyMMdd', { zone: 'utc' });
  if (/^\d{8}/.test(raw) && ofx.isValid) return ofx.toISODate() as string;
  throw invalid(`Invalid date ${value}`);
}

/** RFC 4180: quoted fields, embedded commas/newlines, doubled quotes. Returns rows of cells. */
export function parseCsvRows(content: string): string[][] {
  const text = content.replace(/^﻿/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') {
      if (cell !== '') throw invalid('Quote inside an unquoted field');
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (quoted) throw invalid('Unterminated quote');
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((value) => value.trim() !== ''));
}

function tag(block: string, name: string) {
  const match = block.match(new RegExp(`<${name}>([^<\\n]+)`, 'i'));
  return match?.[1]?.trim() || '';
}

function withOrdinals(lines: Omit<ParsedBankLine, 'ordinal'>[]): ParsedBankLine[] {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const ordinal = (seen.get(line.raw) || 0) + 1;
    seen.set(line.raw, ordinal);
    return { ...line, ordinal };
  });
}

export function parseBankFile(format: BankFormat, content: string): ParsedBankLine[] {
  if (format === 'csv') {
    const rows = parseCsvRows(content);
    if (rows.length < 2) throw invalid('CSV needs a header and rows');
    const header = rows[0].map((h) => h.trim().toLowerCase());
    const dateAt = header.indexOf('date');
    const amountAt = header.indexOf('amount');
    if (dateAt < 0 || amountAt < 0) throw invalid('CSV requires date and amount columns');
    const payeeAt = header.indexOf('payee');
    const memoAt = header.indexOf('memo');
    const fitAt = header.indexOf('fitid');
    return withOrdinals(
      rows.slice(1).map((cols, index) => {
        if (cols.length !== header.length)
          throw invalid(
            `Row ${index + 2} has ${cols.length} columns; header has ${header.length}`,
          );
        const date = isoDate(cols[dateAt]);
        const amount = canonicalAmount(cols[amountAt]);
        const payee = payeeAt >= 0 ? cols[payeeAt].trim() : '';
        const memo = memoAt >= 0 ? cols[memoAt].trim() : '';
        const fitId = fitAt >= 0 ? cols[fitAt].trim() : '';
        const raw = [date, amount, payee, memo, fitId].join('|');
        return { date, amount, payee, memo, fitId, raw };
      }),
    );
  }
  const blocks = content.split(/<STMTTRN>/i).slice(1);
  if (!blocks.length) throw invalid('OFX has no STMTTRN rows');
  return withOrdinals(
    blocks.map((block) => {
      const date = isoDate(tag(block, 'DTPOSTED'));
      const amount = canonicalAmount(tag(block, 'TRNAMT'));
      const payee = tag(block, 'NAME');
      const memo = tag(block, 'MEMO');
      const fitId = tag(block, 'FITID');
      const raw = [date, amount, payee, memo, fitId].join('|');
      return { date, amount, payee, memo, fitId, raw };
    }),
  );
}

export function fingerprint(
  bankAccount: string,
  line: Pick<ParsedBankLine, 'date' | 'amount' | 'fitId' | 'raw' | 'ordinal'>,
) {
  const identity = line.fitId || `${line.raw}#${line.ordinal}`;
  const body = [bankAccount, line.date, line.amount, identity].join('\n');
  return createHash('sha256').update(body).digest('hex');
}
```

- [ ] **Step 4: Re-run the parse tests**

Run: `npm run build && node --test dist/tests/b1-bank-import.test.cjs`

Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add server/engine/bank-parse.ts server/tests/b1-bank-import.test.ts
git commit -m "$(cat <<'EOF'
feat: parse CSV and OFX bank lines with stable fingerprints

EOF
)"
```

---

### Task 2: B1 import, list, and TBBankLine

**Files:**
- Create: `server/engine/bank.ts`
- Modify: `scripts/taikun/service-schema-version.json` to `{ "version": 4 }`
- Modify: `server/engine/migrations.ts` — add migration v4
- Modify: `server/contracts.ts` — add `bank.import` and `bank.list` to `actions` and `payloads`; add `bank.import` to `writeActions`
- Modify: `server/engine/service.ts` — dispatch those two actions after `configured()`
- Modify: `server/tests/b1-bank-import.test.ts` — add engine tests

**Interfaces:**
- Consumes: `parseBankFile`, `fingerprint` from `bank-parse.ts`
- Produces: `importBankLines(db, actor, payload)`, `listBankLines(db, payload)` used by `service.ts`

`bank.import` payload:

```ts
{
  bankAccount: string,
  format: 'csv' | 'ofx',
  content: string,
  sourceLabel: string,
  idempotencyKey: string,
}
```

Return: `{ inserted: number, replayed: number, lines: Array<{ name: string, status: 'review' }> }`

`bank.list` payload:

```ts
{
  status?: 'review' | 'matched' | 'added' | 'excluded' | 'cleared',
  bankAccount?: string,
  from?: string,
  to?: string,
  limit?: number, // default 50, max 200
  offset?: number,
}
```

Return: `{ records, total, limit, offset }`

- [ ] **Step 1: Write failing engine tests at the bottom of `server/tests/b1-bank-import.test.ts`**

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'os';
import path from 'node:path';
import { createEngine } from '../engine.cjs';
import { Actor } from '../contracts';

const admin: Actor = {
  id: 'test:admin',
  role: 'admin',
  kind: 'human',
  companyId: 'taikun',
};
const bookkeeper: Actor = {
  id: 'test:agent',
  role: 'bookkeeper',
  kind: 'agent',
  companyId: 'taikun',
};
const reader: Actor = {
  id: 'test:reader',
  role: 'reader',
  kind: 'human',
  companyId: 'taikun',
};
const setup = {
  companyName: 'Test Company',
  fullname: 'Test Admin',
  email: 'test@example.com',
  bankName: 'Test Bank',
  fiscalYearStart: '2026-01-01',
  fiscalYearEnd: '2026-12-31',
  idempotencyKey: 'b1-setup',
};

test('import stores review lines and does not write the ledger', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b1-'));
  const file = path.join(dir, 'taikun.sqlite');
  const engine = await createEngine(file);
  try {
    await engine.call(admin, 'company.configure', setup);
    const before = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 1,
    })) as { total: number };
    const first = (await engine.call(bookkeeper, 'bank.import', {
      bankAccount: 'Test Bank',
      format: 'csv',
      sourceLabel: 'march.csv',
      content: 'date,amount,payee,memo,fitid\n2026-03-02,-40.00,Staples,Paper,fit-1\n',
      idempotencyKey: 'b1-imp-1',
    })) as { inserted: number; replayed: number };
    assert.equal(first.inserted, 1);
    assert.equal(first.replayed, 0);
    const replay = (await engine.call(bookkeeper, 'bank.import', {
      bankAccount: 'Test Bank',
      format: 'csv',
      sourceLabel: 'march-again.csv',
      content: 'date,amount,payee,memo,fitid\n2026-03-02,-40.00,Staples,Paper,fit-1\n',
      idempotencyKey: 'b1-imp-2',
    })) as { inserted: number; replayed: number };
    assert.equal(replay.inserted, 0);
    assert.equal(replay.replayed, 1);
    const listed = (await engine.call(reader, 'bank.list', {
      status: 'review',
      limit: 200,
    })) as { records: Array<{ status: string }>; total: number };
    assert.equal(listed.total, 1);
    assert.equal(listed.records[0].status, 'review');
    const after = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 1,
    })) as { total: number };
    assert.equal(after.total, before.total);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a reader cannot import and a missing bank account is refused', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b1-auth-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    await assert.rejects(
      () =>
        engine.call(reader, 'bank.import', {
          bankAccount: 'Test Bank',
          format: 'csv',
          sourceLabel: 'x.csv',
          content: 'date,amount\n2026-03-02,-1.00\n',
          idempotencyKey: 'b1-reader',
        }),
      (error: Error & { status?: number }) => error.status === 403,
    );
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'bank.import', {
          bankAccount: 'No Such Bank',
          format: 'csv',
          sourceLabel: 'x.csv',
          content: 'date,amount\n2026-03-02,-1.00\n',
          idempotencyKey: 'b1-bad-bank',
        }),
      /bank/i,
    );
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run B1 tests and confirm the new ones fail**

Run: `npm run typecheck && npm run build && node --test dist/tests/b1-bank-import.test.cjs`

Expected: parse tests PASS; engine tests FAIL (`Unknown action` or 400).

- [ ] **Step 3: Implement v4, contracts, `bank.ts`, and dispatch**

Set `scripts/taikun/service-schema-version.json` to `{ "version": 4 }`.

In `server/engine/migrations.ts`, append:

```ts
{
  version: 4,
  name: 'bank-lines',
  checksum: checksumOf('b1-v4-bank-lines'),
  changesData: false,
  apply: applyBankLines,
},
```

```ts
async function applyBankLines(db: Knex) {
  if (await db.schema.hasTable('TBBankLine')) return;
  await db.schema.createTable('TBBankLine', (table) => {
    table.string('name').primary();
    table.string('bankAccount').notNullable();
    table.string('date').notNullable();
    table.string('amount').notNullable();
    table.string('payee');
    table.string('memo');
    table.string('sourceFingerprint').notNullable().unique();
    table.string('sourceLabel');
    table.text('raw');
    table.string('status').notNullable();
    table.string('documentSchema');
    table.string('documentName');
    table.string('excludeReason');
    table.string('created').notNullable();
    table.string('actor').notNullable();
  });
}
```

In `server/contracts.ts`:

- Add `'bank.import'` and `'bank.list'` to `actions` (keep the original 17 first, then these).
- Add `bank.import` to `writeActions`.
- Add payloads (use existing `date`, `key`, `name` helpers):

```ts
  'bank.import': z
    .object({
      bankAccount: name,
      format: z.enum(['csv', 'ofx']),
      content: z.string().min(1).max(1_000_000),
      sourceLabel: name,
      idempotencyKey: key,
    })
    .strict(),
  'bank.list': z
    .object({
      status: z.enum(['review', 'matched', 'added', 'excluded', 'cleared']).optional(),
      bankAccount: name.optional(),
      from: date.optional(),
      to: date.optional(),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).max(100000).default(0),
    })
    .strict()
    .refine((p) => !p.from || !p.to || p.from <= p.to, 'Date interval is invalid'),
```

Create `server/engine/bank.ts` with `importBankLines` and `listBankLines`:

- Resolve `bankAccount` as an existing Account with `accountType === 'Bank'` and `isGroup` false. Else `AppError(400, 'invalid_bank', ...)`.
- Parse with `parseBankFile`. For each line, `sourceFingerprint = fingerprint(bankAccount, line)`.
- If the fingerprint exists, count `replayed`. Else insert `name: 'BL-' + fingerprint.slice(0, 16)`, `status: 'review'`.
- `listBankLines` filters, orders by `date` desc, `name` desc, returns `total` from count.

In `server/engine/service.ts` `dispatch`, after the `setup_required` guard:

```ts
    if (action === 'bank.import') return plain(await importBankLines(core.knex!, actor, p));
    if (action === 'bank.list') return plain(await listBankLines(core.knex!, p));
```

Reader writes are already blocked by `writeActions`. Do not special-case further.

- [ ] **Step 4: Run B1 tests**

Run: `npm run check` is not required yet; run `npm run typecheck && npm run build && node --test dist/tests/b1-bank-import.test.cjs`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/taikun/service-schema-version.json server/engine/migrations.ts server/engine/bank.ts server/contracts.ts server/engine/service.ts server/tests/b1-bank-import.test.ts
git commit -m "$(cat <<'EOF'
feat: import bank lines into For Review without posting

EOF
)"
```

---

### Task 3: connections.status, discovery, and handoff list

**Files:**
- Modify: `server/engine/service.ts` `connections.status` block (~547)
- Modify: `server/mcp.ts` — descriptions for `bank.import` and `bank.list`
- Modify: `scripts/taikun/handoff.mjs` — append `'bank.import', 'bank.list'` to `actions`
- Modify: `server/tests/b1-bank-import.test.ts` — status + discovery assertions
- Modify: `server/tests/e1-contract.test.ts` only if a test hardcodes the old 17-name list (it uses `[...actions]`; do not freeze 17)

**Interfaces:**
- Consumes: `TBBankLine` from Task 2
- Produces: `connections.status` fields `importAdmitted: true`, `lastImportAt: string | null`, `reviewCount: number`, and a `paths` entry `{ id: 'bank-import', label: 'Statement import', status: 'admitted' }`. Keep existing gateway/email `not_configured` rows.

- [ ] **Step 1: Write the failing status test**

```ts
test('connections.status reports admitted import and review count', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b1-conn-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const empty = (await engine.call(reader, 'connections.status', {})) as {
      importAdmitted: boolean;
      reviewCount: number;
      lastImportAt: string | null;
      paths: Array<{ id: string; status: string }>;
    };
    assert.equal(empty.importAdmitted, true);
    assert.equal(empty.reviewCount, 0);
    assert.equal(empty.lastImportAt, null);
    assert.ok(empty.paths.some((p) => p.id === 'bank-import' && p.status === 'admitted'));
    await engine.call(bookkeeper, 'bank.import', {
      bankAccount: 'Test Bank',
      format: 'csv',
      sourceLabel: 'c.csv',
      content: 'date,amount,fitid\n2026-03-02,-40.00,fit-1\n',
      idempotencyKey: 'b1-conn-1',
    });
    const after = (await engine.call(reader, 'connections.status', {})) as {
      reviewCount: number;
      lastImportAt: string | null;
    };
    assert.equal(after.reviewCount, 1);
    assert.ok(after.lastImportAt);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npm run build && node --test --test-name-pattern="connections.status reports" dist/tests/b1-bank-import.test.cjs`

Expected: FAIL — `importAdmitted` undefined.

- [ ] **Step 3: Implement status, MCP copy, and handoff list**

Replace the `connections.status` return with a read of `TBBankLine` (count `status = review`, max `created`). If the table is missing (should not happen after v4), throw — do not hide it.

Add MCP descriptions:

```ts
  'bank.import':
    'Import a CSV or OFX/QFX statement into For Review. Does not post the ledger or send a bank payment.',
  'bank.list': 'List imported bank lines. Read only.',
```

Append the two action names to `scripts/taikun/handoff.mjs` `actions` so `e8-handoff` `deepEqual` still matches `[...actions]`.

- [ ] **Step 4: Run B1 + E1 + E8 handoff tests**

Run: `npm run build && node --test dist/tests/b1-bank-import.test.cjs dist/tests/e1-contract.test.cjs dist/tests/e8-handoff.test.cjs`

Expected: PASS. E8 resource fixture may take ~20s.

- [ ] **Step 5: Commit**

```bash
git add server/engine/service.ts server/mcp.ts scripts/taikun/handoff.mjs server/tests/b1-bank-import.test.ts
git commit -m "$(cat <<'EOF'
feat: report statement-import status on connections.status

EOF
)"
```

---

### Task 4: B2 suggest, match, exclude, include

**Files:**
- Modify: `server/contracts.ts` — `bank.suggest`, `bank.match`, `bank.exclude`, `bank.include`
- Modify: `server/engine/bank.ts` — those four functions
- Modify: `server/engine/service.ts` — dispatch
- Modify: `server/mcp.ts` — descriptions
- Modify: `scripts/taikun/handoff.mjs` — append the four names
- Create: `server/tests/b2-bank-accept.test.ts`

**Interfaces:**
- Consumes: `TBBankLine` rows with `status: 'review'`
- Produces:

`bank.suggest` `{ name: string }` → `{ candidates: Array<{ schema: 'Payment' | 'JournalEntry', name: string, date: string, amount: string }> }`

`bank.match` `{ name, schema, documentName, reason?: string, idempotencyKey }` → `{ status: 'matched', documentSchema, documentName }`

`bank.exclude` `{ name, reason, idempotencyKey }` → `{ status: 'excluded' }`

`bank.include` `{ name, reason, idempotencyKey }` admin only → `{ status: 'review' }`

Match rules:

- Line status must be `review`.
- Document must be submitted, not cancelled.
- Document must hit `line.bankAccount` in its ledger rows.
- Absolute amount of the live (non-reverted) bank-account ledger movement must equal `abs(line.amount)`.
- `abs(document.date - line.date) <= 3 days` unless `reason` is 3–500 characters.
- No other live line (`matched` | `added` | `cleared`) may already point at that document.

Suggest uses the same amount + 3-day window + unmatched document filter. It does not write.

- [ ] **Step 1: Write failing B2 tests**

```ts
/// <reference path="./better-sqlite3.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'os';
import path from 'node:path';
import { createEngine } from '../engine.cjs';
import { Actor } from '../contracts';

const admin: Actor = {
  id: 'test:admin',
  role: 'admin',
  kind: 'human',
  companyId: 'taikun',
};
const bookkeeper: Actor = {
  id: 'test:agent',
  role: 'bookkeeper',
  kind: 'agent',
  companyId: 'taikun',
};
const reader: Actor = {
  id: 'test:reader',
  role: 'reader',
  kind: 'human',
  companyId: 'taikun',
};
const setup = {
  companyName: 'Test Company',
  fullname: 'Test Admin',
  email: 'test@example.com',
  bankName: 'Test Bank',
  fiscalYearStart: '2026-01-01',
  fiscalYearEnd: '2026-12-31',
  idempotencyKey: 'b2-setup',
};
type WriteResult = { result: { name: string; version: string } };
const write = (value: unknown) => value as WriteResult;

async function postJournal(
  engine: Awaited<ReturnType<typeof createEngine>>,
  key: string,
  date: string,
  debit: [string, string],
  credit: [string, string],
) {
  const created = write(
    await engine.call(bookkeeper, 'document.create', {
      schema: 'JournalEntry',
      data: {
        entryType: 'Journal Entry',
        date,
        accounts: [
          { account: debit[0], debit: debit[1], credit: '0' },
          { account: credit[0], debit: '0', credit: credit[1] },
        ],
      },
      idempotencyKey: key,
    }),
  );
  return write(
    await engine.call(bookkeeper, 'document.submit', {
      schema: 'JournalEntry',
      name: created.result.name,
      expectedVersion: created.result.version,
      idempotencyKey: key + '-s',
    }),
  );
}

test('match links a review line and does not add a ledger row', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b2-match-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const journal = await postJournal(
      engine,
      'b2-j1',
      '2026-03-02',
      ['Office Expenses', '40.00'],
      ['Test Bank', '40.00'],
    );
    const before = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 1,
    })) as { total: number };
    const imported = (await engine.call(bookkeeper, 'bank.import', {
      bankAccount: 'Test Bank',
      format: 'csv',
      sourceLabel: 'm.csv',
      content: 'date,amount,fitid\n2026-03-02,-40.00,fit-m\n',
      idempotencyKey: 'b2-imp-m',
    })) as { lines: Array<{ name: string }> };
    const suggested = (await engine.call(reader, 'bank.suggest', {
      name: imported.lines[0].name,
    })) as { candidates: Array<{ name: string }> };
    assert.ok(suggested.candidates.some((c) => c.name === journal.result.name));
    await engine.call(bookkeeper, 'bank.match', {
      name: imported.lines[0].name,
      schema: 'JournalEntry',
      documentName: journal.result.name,
      idempotencyKey: 'b2-match-1',
    });
    const listed = (await engine.call(reader, 'bank.list', {
      status: 'matched',
    })) as { total: number };
    assert.equal(listed.total, 1);
    const after = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 1,
    })) as { total: number };
    assert.equal(after.total, before.total);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('exclude leaves the trial balance unchanged and include needs admin', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b2-ex-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    await postJournal(engine, 'b2-ex-j', '2026-03-01', ['Office Expenses', '9.00'], ['Test Bank', '9.00']);
    const trialBalance = () =>
      engine.call(reader, 'report.run', {
        report: 'TrialBalance',
        filters: { fromDate: '2026-01-01', toDate: '2026-12-31' },
      }) as Promise<{ rows: unknown[] }>;
    const before = await trialBalance();
    const imported = (await engine.call(bookkeeper, 'bank.import', {
      bankAccount: 'Test Bank',
      format: 'csv',
      sourceLabel: 'e.csv',
      content: 'date,amount,fitid\n2026-03-04,-12.00,fit-e\n',
      idempotencyKey: 'b2-imp-e',
    })) as { lines: Array<{ name: string }> };
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'bank.exclude', {
          name: imported.lines[0].name,
          idempotencyKey: 'b2-ex-bad',
        }),
      /reason/i,
    );
    await engine.call(bookkeeper, 'bank.exclude', {
      name: imported.lines[0].name,
      reason: 'Personal coffee. Not a company cost.',
      idempotencyKey: 'b2-ex-1',
    });
    const after = await trialBalance();
    assert.ok(before.rows.length > 0, 'the trial balance has the posted journal');
    assert.deepEqual(after.rows, before.rows, 'exclude wrote nothing to the ledger');
    const ledger = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 1,
    })) as { total: number };
    assert.equal(ledger.total, 2, 'only the manual journal has ledger rows');
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'bank.include', {
          name: imported.lines[0].name,
          reason: 'Put it back in review.',
          idempotencyKey: 'b2-in-bk',
        }),
      (error: Error & { status?: number }) => error.status === 403,
    );
    const included = (await engine.call(admin, 'bank.include', {
      name: imported.lines[0].name,
      reason: 'Put it back in review.',
      idempotencyKey: 'b2-in-1',
    })) as { status: string };
    assert.equal(included.status, 'review');
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run B2 tests and confirm they fail**

Run: `npm run build && node --test dist/tests/b2-bank-accept.test.cjs`

Expected: FAIL — unknown action `bank.suggest`.

- [ ] **Step 3: Implement suggest, match, exclude, include**

Contracts:

```ts
  'bank.suggest': z.object({ name }).strict(),
  'bank.match': z
    .object({
      name,
      schema: z.enum(['Payment', 'JournalEntry']),
      documentName: name,
      reason: z.string().min(3).max(500).optional(),
      idempotencyKey: key,
    })
    .strict(),
  'bank.exclude': z
    .object({ name, reason: z.string().min(3).max(500), idempotencyKey: key })
    .strict(),
  'bank.include': z
    .object({ name, reason: z.string().min(3).max(500), idempotencyKey: key })
    .strict(),
```

`writeActions`: add `bank.match`, `bank.exclude`, `bank.include`.  
`adminActions`: add `bank.include`.

Implement the four functions in `bank.ts`. For document date, read `JournalEntry.date` / `Payment.date` and compare calendar days in UTC. For a ledger hit, query `AccountingLedgerEntry` where `account = bankAccount`, `referenceType = schema`, `referenceName = documentName`, and `reverted` / `reverts` are empty or falsy. Sum live `debit` minus `credit` on that account; `abs` must equal `abs(line.amount)`.

Dispatch in `service.ts`. Add MCP descriptions. Append names on the handoff list.

- [ ] **Step 4: Run B2 + B1 + E8 handoff**

Run: `npm run build && node --test dist/tests/b1-bank-import.test.cjs dist/tests/b2-bank-accept.test.cjs dist/tests/e8-handoff.test.cjs`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/contracts.ts server/engine/bank.ts server/engine/service.ts server/mcp.ts scripts/taikun/handoff.mjs server/tests/b2-bank-accept.test.ts
git commit -m "$(cat <<'EOF'
feat: match and exclude bank lines without a second posting

EOF
)"
```

---

### Task 5: B2 Add, Owner Contributions, and cancel-add

**Files:**
- Modify: `fixtures/verified/us.json`, `fixtures/verified/standardCOA.json`, `src/setup/standardCOA.ts` — Equity leaf `Owner Contributions` with `accountType: Equity`, immediately after `Owner Draws`
- Modify: `server/tests/foundation.test.ts` — add `'Owner Contributions'` to the required account list
- Modify: `server/contracts.ts` — `bank.add`
- Modify: `server/engine/bank.ts` — `addBankLine`
- Modify: `server/engine/service.ts` — dispatch Add; after `document.cancel` succeeds, call `resetBankLineAfterCancel(db, schema.name, doc.name)`
- Modify: `server/mcp.ts`, `scripts/taikun/handoff.mjs`
- Modify: `server/tests/b2-bank-accept.test.ts`

**Interfaces:**
- Consumes: review line; existing `document.create` / `document.submit` behavior
- Produces: `bank.add` creates and submits in the same engine transaction, sets line `status: 'added'`

`bank.add` payload:

```ts
{
  name: string,
  kind: 'journal' | 'payment',
  categoryAccount?: string,
  otherBankAccount?: string,
  party?: string,
  paymentType?: 'Pay' | 'Receive',
  idempotencyKey: string,
}
```

Journal mapping (signed `line.amount`, expense negative):

- Transfer: `kind: 'journal'` + `otherBankAccount`. Debit the destination when amount > 0, else credit it. The other side is `line.bankAccount`.
- Category: debit `categoryAccount` and credit bank when amount < 0; reverse when amount > 0.
- Owner draw: `categoryAccount: 'Owner Draws'` and amount < 0.
- Owner contribution: `categoryAccount: 'Owner Contributions'` and amount > 0.

Payment mapping: `kind: 'payment'` requires `party` and `paymentType`; `categoryAccount` and `otherBankAccount` must be absent. `Receive` (amount > 0): `account` = the party's Receivable default, `paymentAccount` = `line.bankAccount`. `Pay` (amount < 0): `account` = `line.bankAccount`, `paymentAccount` = the party's Payable default. `amount` = `abs(line.amount)`. Leave `for` empty; invoice application is out of this increment. Refuse a sign that does not match `paymentType`. This path is only for AR/AP parties, not Office Expenses.

`resetBankLineAfterCancel`: if a line has `documentSchema` + `documentName` and `status === 'added'`, set `status: 'review'` and clear those two fields.

- [ ] **Step 1: Write failing Add and chart tests**

Append to `b2-bank-accept.test.ts`:

```ts
test('add posts an office expense journal and cancel returns the line to review', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b2-add-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const imported = (await engine.call(bookkeeper, 'bank.import', {
      bankAccount: 'Test Bank',
      format: 'csv',
      sourceLabel: 'a.csv',
      content: 'date,amount,payee,fitid\n2026-03-02,-40.00,Staples,fit-a\n',
      idempotencyKey: 'b2-imp-a',
    })) as { lines: Array<{ name: string }> };
    const added = (await engine.call(bookkeeper, 'bank.add', {
      name: imported.lines[0].name,
      kind: 'journal',
      categoryAccount: 'Office Expenses',
      idempotencyKey: 'b2-add-1',
    })) as { status: string; documentSchema: string; documentName: string };
    assert.equal(added.status, 'added');
    assert.equal(added.documentSchema, 'JournalEntry');
    const ledger = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 200,
    })) as { records: Array<{ data: Record<string, unknown> }> };
    const live = ledger.records.filter((row) => !row.data.reverted && !row.data.reverts);
    const byAccount = new Map<string, { debit: number; credit: number }>();
    for (const row of live) {
      const account = String(row.data.account);
      const cur = byAccount.get(account) || { debit: 0, credit: 0 };
      cur.debit += Number(row.data.debit);
      cur.credit += Number(row.data.credit);
      byAccount.set(account, cur);
    }
    assert.deepEqual(byAccount.get('Office Expenses'), { debit: 40, credit: 0 });
    assert.deepEqual(byAccount.get('Test Bank'), { debit: 0, credit: 40 });
    const version = (await engine.call(reader, 'document.get', {
      schema: 'JournalEntry',
      name: added.documentName,
    })) as { version: string };
    await engine.call(admin, 'document.cancel', {
      schema: 'JournalEntry',
      name: added.documentName,
      expectedVersion: version.version,
      reason: 'Wrong category. Re-add from the bank line.',
      idempotencyKey: 'b2-cancel-add',
    });
    const again = (await engine.call(reader, 'bank.list', { status: 'review' })) as {
      total: number;
    };
    assert.equal(again.total, 1);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('owner draw and owner contribution post to equity, not profit and loss', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b2-eq-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const accounts = (await engine.call(reader, 'document.list', {
      schema: 'Account',
      limit: 200,
    })) as { records: Array<{ name: string }> };
    assert.ok(accounts.records.some((row) => row.name === 'Owner Contributions'));
    await engine.call(bookkeeper, 'bank.import', {
      bankAccount: 'Test Bank',
      format: 'csv',
      sourceLabel: 'eq.csv',
      content:
        'date,amount,fitid\n2026-04-01,-75.00,fit-draw\n2026-04-02,200.00,fit-cont\n',
      idempotencyKey: 'b2-imp-eq',
    });
    const lines = (await engine.call(reader, 'bank.list', { limit: 200 })) as {
      records: Array<{ name: string; amount: string }>;
    };
    const draw = lines.records.find((row) => row.amount === '-75.00')!;
    const cont = lines.records.find((row) => row.amount === '200.00')!;
    await engine.call(bookkeeper, 'bank.add', {
      name: draw.name,
      kind: 'journal',
      categoryAccount: 'Owner Draws',
      idempotencyKey: 'b2-add-draw',
    });
    await engine.call(bookkeeper, 'bank.add', {
      name: cont.name,
      kind: 'journal',
      categoryAccount: 'Owner Contributions',
      idempotencyKey: 'b2-add-cont',
    });
    const pnl = (await engine.call(reader, 'report.run', {
      report: 'ProfitAndLoss',
      filters: { basedOn: 'Until Date', toDate: '2026-12-31', count: 1, periodicity: 'Yearly' },
    })) as { rows: Array<{ cells?: Array<{ value?: string }> }> };
    const names = JSON.stringify(pnl);
    assert.doesNotMatch(names, /Owner Draws|Owner Contributions/);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('add posts a customer receipt as a submitted Payment against Accounts Receivable', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b2-pay-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    await engine.call(bookkeeper, 'document.create', {
      schema: 'Party',
      data: { name: 'Acme', role: 'Customer' },
      idempotencyKey: 'b2-party-acme',
    });
    const imported = (await engine.call(bookkeeper, 'bank.import', {
      bankAccount: 'Test Bank',
      format: 'csv',
      sourceLabel: 'p.csv',
      content: 'date,amount,payee,fitid\n2026-03-06,250.00,Acme,fit-p\n',
      idempotencyKey: 'b2-imp-p',
    })) as { lines: Array<{ name: string }> };
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'bank.add', {
          name: imported.lines[0].name,
          kind: 'payment',
          party: 'Acme',
          paymentType: 'Pay',
          idempotencyKey: 'b2-add-p-bad',
        }),
      /Receive|sign/i,
    );
    const added = (await engine.call(bookkeeper, 'bank.add', {
      name: imported.lines[0].name,
      kind: 'payment',
      party: 'Acme',
      paymentType: 'Receive',
      idempotencyKey: 'b2-add-p',
    })) as { status: string; documentSchema: string; documentName: string };
    assert.equal(added.status, 'added');
    assert.equal(added.documentSchema, 'Payment');
    const ledger = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 200,
    })) as { records: Array<{ data: Record<string, unknown> }> };
    const rows = ledger.records
      .filter((row) => !row.data.reverted && !row.data.reverts)
      .map((row) => [row.data.account, row.data.debit, row.data.credit])
      .sort();
    assert.deepEqual(rows, [
      ['Accounts Receivable', '0', '250'],
      ['Test Bank', '250', '0'],
    ].sort());
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a reader cannot add', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b2-r-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const imported = (await engine.call(bookkeeper, 'bank.import', {
      bankAccount: 'Test Bank',
      format: 'csv',
      sourceLabel: 'r.csv',
      content: 'date,amount,fitid\n2026-03-02,-5.00,fit-r\n',
      idempotencyKey: 'b2-imp-r',
    })) as { lines: Array<{ name: string }> };
    await assert.rejects(
      () =>
        engine.call(reader, 'bank.add', {
          name: imported.lines[0].name,
          kind: 'journal',
          categoryAccount: 'Office Expenses',
          idempotencyKey: 'b2-add-r',
        }),
      (error: Error & { status?: number }) => error.status === 403,
    );
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run B2 and confirm the new tests fail**

Run: `npm run build && node --test dist/tests/b2-bank-accept.test.cjs`

Expected: FAIL — unknown action `bank.add` and missing `Owner Contributions`.

Note: the ledger debit/credit values above are whatever `document.list` returns for `AccountingLedgerEntry` money fields. Confirm the string form (`'250'` vs `'250.00'`) against the E6 fixtures before asserting; do not compare through `Number()`.

- [ ] **Step 3: Implement chart leaf, add, and cancel hook**

Copy the `Owner Draws` block in all three chart files and name the new leaf `Owner Contributions`. Do not rename `Capital Stock`.

`bank.add` must create and submit inside the same `service.ts` write transaction that already wraps document writes (do not open a second Knex transaction). Prefer calling the existing in-transaction document create/submit helpers already used by `document.create` / `document.submit`. If those helpers are not exported, run the same `fyo` create+submit path used there, then update `TBBankLine` before commit.

After `await doc.cancel()` in `document.cancel`, call `resetBankLineAfterCancel`.

Add `bank.add` to `writeActions`. Update handoff + MCP.

- [ ] **Step 4: Run B2, foundation account list, and full service tests**

Run: `npm run typecheck && npm run build && node --test dist/tests/b2-bank-accept.test.cjs dist/tests/foundation.test.cjs`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add fixtures/verified/us.json fixtures/verified/standardCOA.json src/setup/standardCOA.ts server/tests/foundation.test.ts server/contracts.ts server/engine/bank.ts server/engine/service.ts server/mcp.ts scripts/taikun/handoff.mjs server/tests/b2-bank-accept.test.ts
git commit -m "$(cat <<'EOF'
feat: add bank lines into posted journals and reset on cancel

EOF
)"
```

---

### Task 6: Tabler For Review

**Files:**
- Modify: `web/index.html` — nav link `Bank` → `#bank`
- Modify: `web/app.js` — `bankView()`; route `#bank`
- Modify: `scripts/taikun/browser-check.mjs` — open Bank after setup
- No new CSS file. No `<style>` block.

**Interfaces:**
- Consumes: `bank.list`, `bank.suggest`, `bank.match`, `bank.add`, `bank.exclude`
- Produces: thin UI only. Category and document name come from inputs. No JS classification.

- [ ] **Step 1: Write the failing browser assertion**

In `scripts/taikun/browser-check.mjs`, after the workspace heading is visible, add:

```js
  await page.getByRole('link', { name: 'Bank', exact: true }).click();
  await page.getByRole('heading', { name: 'For Review' }).waitFor();
```

- [ ] **Step 2: Run the browser check and confirm it fails**

Run: `BOOKS_BROWSER_CHANNEL=chrome npm run test:browser`

Expected: FAIL — no Bank link or For Review heading.

- [ ] **Step 3: Implement the thin page**

In `web/index.html`, under Workspace, before Connections:

```html
            <a href="#bank" data-nav="bank"
              ><i class="ti ti-building-bank" aria-hidden="true"></i> Bank</a
            >
```

In `web/app.js`, add `async function bankView()`:

- `api('bank.list', { status: 'review', limit: 200 })`
- Table columns: Date, Amount, Payee, Memo, Actions
- Each row: Match (schema + document name inputs + button → `bank.match`), Add (kind journal default, category account input → `bank.add`), Exclude (reason input → `bank.exclude`)
- Empty state: “No statement lines in For Review.”
- Use existing `heading`, `makeTable`, `button`, `notify`

In `route()`, `else if (view === 'bank') await bankView();`

- [ ] **Step 4: Re-run the browser check**

Run: `BOOKS_BROWSER_CHANNEL=chrome npm run test:browser`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web/index.html web/app.js scripts/taikun/browser-check.mjs
git commit -m "$(cat <<'EOF'
feat: show For Review on a thin Tabler bank page

EOF
)"
```

---

### Task 7: B3 statement reconcile

**Files:**
- Modify: `scripts/taikun/service-schema-version.json` to `{ "version": 5 }`
- Modify: `server/engine/migrations.ts` — v5 `TBBankReconcile`
- Modify: `server/contracts.ts` — `bank.reconcile`
- Modify: `server/engine/bank.ts` — `reconcileBank`
- Modify: `server/engine/service.ts` — dispatch
- Modify: `server/mcp.ts`, `scripts/taikun/handoff.mjs`
- Create: `server/tests/b3-bank-reconcile.test.ts`

**Interfaces:**
- Consumes: lines in `matched` or `added` for one `bankAccount`
- Produces: `TBBankReconcile` and those lines `status: 'cleared'`

`bank.reconcile` payload:

```ts
{
  bankAccount: string,
  statementDate: string,
  endingBalance: string, // two decimals
  names: string[], // line names
  idempotencyKey: string,
}
```

Math: `beginning = last TBBankReconcile.endingBalance for that account, else '0.00'`.  
`clearedMovement = sum(amount of named lines)` (signed).  
`beginning + clearedMovement === endingBalance` using integer cents. Else `AppError(400, 'invalid_reconcile', 'Statement difference must be 0.00')`.

Refuse a name that is not `matched` or `added`, or a different bank account. Do not write `TBPeriodLock`. No unreconcile action.

- [ ] **Step 1: Write failing B3 tests**

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'os';
import path from 'node:path';
import { createEngine } from '../engine.cjs';
import { Actor } from '../contracts';

const admin: Actor = {
  id: 'test:admin',
  role: 'admin',
  kind: 'human',
  companyId: 'taikun',
};
const bookkeeper: Actor = {
  id: 'test:agent',
  role: 'bookkeeper',
  kind: 'agent',
  companyId: 'taikun',
};
const reader: Actor = {
  id: 'test:reader',
  role: 'reader',
  kind: 'human',
  companyId: 'taikun',
};
const setup = {
  companyName: 'Test Company',
  fullname: 'Test Admin',
  email: 'test@example.com',
  bankName: 'Test Bank',
  fiscalYearStart: '2026-01-01',
  fiscalYearEnd: '2026-12-31',
  idempotencyKey: 'b3-setup',
};

async function reviewLine(
  engine: Awaited<ReturnType<typeof createEngine>>,
  key: string,
  date: string,
  amount: string,
  fit: string,
) {
  const imported = (await engine.call(bookkeeper, 'bank.import', {
    bankAccount: 'Test Bank',
    format: 'csv',
    sourceLabel: key + '.csv',
    content: `date,amount,fitid\n${date},${amount},${fit}\n`,
    idempotencyKey: key,
  })) as { lines: Array<{ name: string }> };
  return imported.lines[0].name;
}

test('reconcile finishes only at a zero difference and marks cleared lines', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b3-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const name = await reviewLine(engine, 'b3-imp-1', '2026-03-02', '-40.00', 'fit-b3');
    await engine.call(bookkeeper, 'bank.add', {
      name,
      kind: 'journal',
      categoryAccount: 'Office Expenses',
      idempotencyKey: 'b3-add-1',
    });
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'bank.reconcile', {
          bankAccount: 'Test Bank',
          statementDate: '2026-03-31',
          endingBalance: '0.00',
          names: [name],
          idempotencyKey: 'b3-bad',
        }),
      /0\.00|difference/i,
    );
    await engine.call(bookkeeper, 'bank.reconcile', {
      bankAccount: 'Test Bank',
      statementDate: '2026-03-31',
      endingBalance: '-40.00',
      names: [name],
      idempotencyKey: 'b3-ok',
    });
    const cleared = (await engine.call(reader, 'bank.list', { status: 'cleared' })) as {
      total: number;
    };
    assert.equal(cleared.total, 1);
    const periods = (await engine.call(reader, 'period.list', {})) as unknown[];
    assert.equal(periods.length, 0);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a second reconcile uses the prior ending balance as beginning', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b3b-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const first = await reviewLine(engine, 'b3-imp-a', '2026-03-02', '-40.00', 'fit-a');
    const second = await reviewLine(engine, 'b3-imp-b', '2026-04-02', '100.00', 'fit-b');
    await engine.call(bookkeeper, 'bank.add', {
      name: first,
      kind: 'journal',
      categoryAccount: 'Office Expenses',
      idempotencyKey: 'b3-add-a',
    });
    await engine.call(bookkeeper, 'bank.add', {
      name: second,
      kind: 'journal',
      categoryAccount: 'Owner Contributions',
      idempotencyKey: 'b3-add-b',
    });
    await engine.call(bookkeeper, 'bank.reconcile', {
      bankAccount: 'Test Bank',
      statementDate: '2026-03-31',
      endingBalance: '-40.00',
      names: [first],
      idempotencyKey: 'b3-r1',
    });
    await engine.call(bookkeeper, 'bank.reconcile', {
      bankAccount: 'Test Bank',
      statementDate: '2026-04-30',
      endingBalance: '60.00',
      names: [second],
      idempotencyKey: 'b3-r2',
    });
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run B3 tests and confirm they fail**

Run: `npm run build && node --test dist/tests/b3-bank-reconcile.test.cjs`

Expected: FAIL — unknown action `bank.reconcile`.

- [ ] **Step 3: Implement v5 and reconcile**

```ts
{
  version: 5,
  name: 'bank-reconcile',
  checksum: checksumOf('b3-v5-bank-reconcile'),
  changesData: false,
  apply: applyBankReconcile,
}
```

```ts
async function applyBankReconcile(db: Knex) {
  if (await db.schema.hasTable('TBBankReconcile')) return;
  await db.schema.createTable('TBBankReconcile', (table) => {
    table.string('name').primary();
    table.string('bankAccount').notNullable();
    table.string('statementDate').notNullable();
    table.string('beginningBalance').notNullable();
    table.string('endingBalance').notNullable();
    table.text('lineNames').notNullable();
    table.string('actor').notNullable();
    table.string('created').notNullable();
  });
}
```

Add `bank.reconcile` to `writeActions`. Store `lineNames` as JSON. Update handoff.

- [ ] **Step 4: Run B3 + E7 schema-version equality**

Run: `npm run build && node --test dist/tests/b3-bank-reconcile.test.cjs dist/tests/e7-recovery.test.cjs`

Expected: PASS. E7 reads the shared JSON version.

- [ ] **Step 5: Commit**

```bash
git add scripts/taikun/service-schema-version.json server/engine/migrations.ts server/engine/bank.ts server/contracts.ts server/engine/service.ts server/mcp.ts scripts/taikun/handoff.mjs server/tests/b3-bank-reconcile.test.ts
git commit -m "$(cat <<'EOF'
feat: finish a bank reconcile only when the difference is zero

EOF
)"
```

---

### Task 8: Tabler Reconcile, HTTP/MCP Add parity, and plan close-out

**Files:**
- Modify: `web/index.html` — `#reconcile`
- Modify: `web/app.js` — `reconcileView()`
- Modify: `scripts/taikun/browser-check.mjs` — open Reconcile
- Modify: `server/tests/b2-bank-accept.test.ts` or `server/tests/b3-bank-reconcile.test.ts` — HTTP + MCP Add parity (copy the E1 HTTP/MCP harness: `createApplication` + MCP client)
- Modify: `docs/BUILD-PLAN.md` — Banking = `Implemented; not deployed` after this task’s check is green
- Modify: `docs/handoff/2026-09-14-e8-engine-increment.md` — change the banking gap line to: live gateway, Auto-Add, and real SVB import are not started. File import, Match, Add, Exclude, and Reconcile are in this increment.

**Interfaces:**
- Consumes: `bank.list` (`matched` + `added`), `bank.reconcile`
- Produces: thin Reconcile page; one HTTP/MCP parity test

- [ ] **Step 1: Write the failing HTTP/MCP test and browser assertion**

HTTP/MCP test (put in `b3-bank-reconcile.test.ts`): start `createApplication` as in `e1-contract.test.ts`, import via HTTP `POST /api/v1/operations/bank.add` after session, and call MCP tool `books_bank_add` with the same payload shape on a second line. Assert both lines `status === 'added'` and both have a `JournalEntry` name.

Browser: after Bank, click `Reconcile` and wait for heading `Reconcile`.

- [ ] **Step 2: Run those checks and confirm they fail**

Run: `npm run build && node --test --test-name-pattern="HTTP and MCP" dist/tests/b3-bank-reconcile.test.cjs`  
Run: `BOOKS_BROWSER_CHANNEL=chrome npm run test:browser`

Expected: FAIL — missing Reconcile route and/or MCP tool.

- [ ] **Step 3: Implement the page, parity test, and docs**

Nav link `Reconcile` → `#reconcile`.  
`reconcileView()`: inputs for statement date and ending balance; checklist of `matched` and `added` lines; live difference in cents; Finish calls `bank.reconcile` only from those checked names. No JS plug to force zero.

MCP description: `'Finish a statement reconcile. Difference must be 0.00. Does not close an accounting period.'`

- [ ] **Step 4: Run the full gate**

Run:

```bash
npm run check
git diff --check
BOOKS_BROWSER_CHANNEL=chrome npm run test:browser
```

Expected: typecheck clean; all service tests PASS including B1/B2/B3; inherited 13/489; browser PASS; no whitespace errors.

- [ ] **Step 5: Commit**

```bash
git add web/index.html web/app.js scripts/taikun/browser-check.mjs server/tests/b3-bank-reconcile.test.ts server/mcp.ts docs/BUILD-PLAN.md docs/handoff/2026-09-14-e8-engine-increment.md
git commit -m "$(cat <<'EOF'
feat: add the reconcile page and HTTP/MCP bank add parity

EOF
)"
```

Do not merge. Do not deploy. Open a PR only when the assignee asks.

---

## Self-review

**Spec coverage**

| Spec section | Task |
| --- | --- |
| 4.1 For Review, fingerprints, no post | 1, 2 |
| 4.2 Match + suggest | 4 |
| 4.3 Add (journal categories, AR/AP Payment) + cancel returns to review | 5 |
| 4.4 Exclude / include | 4 |
| 4.5 Reconcile zero difference, no period.close | 7 |
| 4.6 Owner Draws / Contributions | 5 |
| 5 tables | 2, 7 |
| 6 actions, roles, MCP names | 2–7 |
| 7 CSV + OFX | 1 |
| 8 Tabler | 6, 8 |
| 9 agent = authorized actor | roles on actions |
| 10 listed tests | 2, 4, 5, 7, 8 |
| 11 B1 B2 B3 | Tasks 1–3 / 4–6 / 7–8 |
| 12 out of increment | no gateway, no deploy, no invoice application (`PaymentFor` empty) |

**Placeholders:** none.

**Type names:** `ParsedBankLine`, `fingerprint`, `bank.import` / `list` / `suggest` / `match` / `add` / `exclude` / `include` / `reconcile` are used the same way in later tasks.
