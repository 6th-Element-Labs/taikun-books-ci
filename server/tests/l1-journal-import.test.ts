import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'os';
import path from 'node:path';
import { createEngine } from '../engine.cjs';
import { Actor } from '../contracts';
import { parseJournalCsv, importJournalRows } from '../journal-import';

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
  idempotencyKey: 'l1-setup',
};
type ReportView = {
  columns: Array<{ label: string; fieldname: string }>;
  rows: Array<{ cells: Array<{ value?: string; rawValue?: unknown }> }>;
};
const HEADER = 'date,description,amount,debitAccount,creditAccount,reference';
const LOAN = 'Shareholder Loan – S. Ridder';

function cents(value: unknown) {
  const text = String(value ?? '')
    .replace(/[^0-9.-]/g, '')
    .trim();
  if (!text || text === '-' || text === '.') return 0;
  const negative = text.startsWith('-');
  const [whole = '0', fraction = ''] = text.replace(/^-/, '').split('.');
  const total = Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
  return negative ? -total : total;
}

function periodTotals(report: ReportView, name: string) {
  const row = report.rows.find(
    (item) => item.cells?.[0]?.rawValue === name || item.cells?.[0]?.value === name,
  );
  assert.ok(row, `missing report row ${name}`);
  return {
    debit: cents(row.cells[3]?.rawValue ?? row.cells[3]?.value),
    credit: cents(row.cells[4]?.rawValue ?? row.cells[4]?.value),
  };
}

test('journal csv parse: keys are content-derived, duplicates distinct, order-free', () => {
  const a = `2026-03-01,Cursor Pro,20.00,Office Expenses,${LOAN},Apple Card`;
  const b = `2026-03-02,Starlink,120.00,Office Expenses,${LOAN},Amex`;
  const first = parseJournalCsv([HEADER, a, a, b].join('\n'));
  assert.equal(first.length, 3);
  assert.notEqual(first[0].key, first[1].key, 'identical rows must get distinct keys');
  assert.match(first[0].key, /^jcsv-[0-9a-f]{40}$/);
  const second = parseJournalCsv([HEADER, b, a, a].join('\r\n'));
  assert.deepEqual(
    first.map((row) => row.key).sort(),
    second.map((row) => row.key).sort(),
    'row order among different rows must not change the key set',
  );
  assert.equal(first[0].remark, 'Cursor Pro. Paid with: Apple Card');
  assert.equal(first[0].amount, '20.00');
  const quoted = parseJournalCsv(
    [HEADER, `2026-03-03,"Fiverr, ""SEO"" work",1234.5,Office Expenses,${LOAN},`].join('\n'),
  );
  assert.equal(quoted[0].description, 'Fiverr, "SEO" work');
  assert.equal(quoted[0].amount, '1234.50');
  assert.equal(quoted[0].remark, 'Fiverr, "SEO" work');
});

test('journal csv parse: rejects bad rows with the row number', () => {
  const bad = (line: string, pattern: RegExp) =>
    assert.throws(() => parseJournalCsv([HEADER, line].join('\n')), pattern);
  bad(`2026-13-01,x,1.00,Office Expenses,${LOAN},`, /row 2.*date/i);
  bad(`2026-03-01,x,-1.00,Office Expenses,${LOAN},`, /row 2.*amount/i);
  bad(`2026-03-01,x,0,Office Expenses,${LOAN},`, /row 2.*amount/i);
  bad(`2026-03-01,x,1.005,Office Expenses,${LOAN},`, /row 2.*amount/i);
  bad(`2026-03-01,,1.00,Office Expenses,${LOAN},`, /row 2.*description/i);
  bad(`2026-03-01,x,1.00,,${LOAN},`, /row 2.*debitAccount/i);
  bad(`2026-03-01,x,1.00,Office Expenses,Office Expenses,`, /row 2.*same account/i);
  assert.throws(
    () => parseJournalCsv('date,amount\n2026-03-01,1.00'),
    /header/i,
  );
  assert.throws(() => parseJournalCsv(HEADER + '\n'), /no rows/i);
});

test('importJournalRows posts each row once, replays safely, and accepts pre-fiscal-year dates', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-l1-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    await engine.call(bookkeeper, 'document.create', {
      schema: 'Account',
      data: {
        name: LOAN,
        rootType: 'Liability',
        parentAccount: 'Long-term Liabilities',
        isGroup: false,
      },
      idempotencyKey: 'l1-acct-loan',
    });
    await engine.call(bookkeeper, 'document.create', {
      schema: 'Account',
      data: {
        name: 'Telecom & Internet',
        rootType: 'Expense',
        parentAccount: 'Operating Expenses',
        isGroup: false,
      },
      idempotencyKey: 'l1-acct-telecom',
    });
    const rows = parseJournalCsv(
      [
        HEADER,
        `2023-03-05,Starlink Business,580.25,Telecom & Internet,${LOAN},master`,
        `2026-02-10,Cursor Pro,20.00,Office Expenses,${LOAN},Apple Card`,
        `2026-02-10,Cursor Pro,20.00,Office Expenses,${LOAN},Apple Card`,
        `2026-04-01,Google Fi,312.40,Telecom & Internet,${LOAN},Amex`,
      ].join('\n'),
    );
    const call = (action: string, payload: Record<string, unknown>) =>
      engine.call(bookkeeper, action as never, payload as never);
    const logs: string[] = [];
    const first = await importJournalRows({ rows, call, log: (line) => logs.push(line) });
    assert.equal(first.posted, 4);
    assert.equal(first.replayed, 0);
    assert.equal(first.failed, 0);
    assert.deepEqual(first.totals, { 'Telecom & Internet': '892.65', 'Office Expenses': '40.00' });
    const second = await importJournalRows({ rows, call, log: () => undefined });
    assert.equal(second.posted, 0);
    assert.equal(second.replayed, 4);
    const journals = (await engine.call(reader, 'document.list', {
      schema: 'JournalEntry',
      limit: 200,
    })) as { total: number; records: Array<{ name: string }> };
    assert.equal(journals.total, 4);
    for (const record of journals.records) {
      const doc = (await engine.call(reader, 'document.get', {
        schema: 'JournalEntry',
        name: record.name,
      })) as { data: { submitted: unknown; date: string; userRemark?: string } };
      assert.ok(doc.data.submitted, `${record.name} must be posted`);
      assert.match(String(doc.data.userRemark), /Paid with: /);
    }
    const early = (await engine.call(reader, 'report.run', {
      report: 'TrialBalance',
      filters: { fromDate: '2023-01-01', toDate: '2023-12-31' },
    })) as ReportView;
    assert.deepEqual(periodTotals(early, 'Telecom & Internet'), { debit: 58025, credit: 0 });
    assert.deepEqual(periodTotals(early, LOAN), { debit: 0, credit: 58025 });
    const all = (await engine.call(reader, 'report.run', {
      report: 'TrialBalance',
      filters: { fromDate: '2023-01-01', toDate: '2026-12-31' },
    })) as ReportView;
    assert.deepEqual(periodTotals(all, LOAN), { debit: 0, credit: 93265 });
    assert.deepEqual(periodTotals(all, 'Telecom & Internet'), { debit: 89265, credit: 0 });
    assert.deepEqual(periodTotals(all, 'Office Expenses'), { debit: 4000, credit: 0 });
    // A balance sheet is a position at a date. The 2023 advance must still be
    // in the loan balance at the end of 2026, and at the end of 2025.
    const sheet = (await engine.call(reader, 'report.run', {
      report: 'BalanceSheet',
      filters: { basedOn: 'Until Date', toDate: '2026-12-31', count: 2, periodicity: 'Yearly' },
    })) as ReportView;
    const loanRow = sheet.rows.find(
      (item) => item.cells?.[0]?.rawValue === LOAN || item.cells?.[0]?.value === LOAN,
    );
    assert.ok(loanRow, 'balance sheet must list the loan');
    const columns = loanRow.cells.slice(1).map((c) => cents(c.rawValue ?? c.value));
    assert.deepEqual(columns, [93265, 58025], 'loan balance at 2026-12-31 and at 2025-12-31');
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('importJournalRows stops on the first failing row and reports it', async () => {
  const rows = parseJournalCsv(
    [HEADER, `2026-02-10,Cursor Pro,20.00,No Such Account,${LOAN},`].join('\n'),
  );
  const call = async () => {
    throw new Error('Account No Such Account does not exist');
  };
  await assert.rejects(
    () => importJournalRows({ rows, call, log: () => undefined }),
    /row 2.*No Such Account/i,
  );
});

test('journal CSV keeps large cent values exact and flags a cancelled imported journal', async () => {
  const rows = parseJournalCsv(
    HEADER + `\n2026-03-03,Migration,90071992547409.95,Office Expenses,${LOAN},`,
  );
  assert.equal(rows[0].amount, '90071992547409.95');
  await assert.rejects(
    () => importJournalRows({
      rows,
      log: () => {},
      call: async (action) => action === 'document.create'
        ? { result: { name: 'fixture-journal', version: 'fixture-version' } }
        : { status: 'Cancelled', data: { submitted: 1, cancelled: 1 } },
    }),
    /previously imported journal was cancelled/,
  );
});
