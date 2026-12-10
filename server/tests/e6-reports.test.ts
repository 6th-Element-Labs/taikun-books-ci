/// <reference path="./better-sqlite3.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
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
  idempotencyKey: 'e6-setup',
};

type RecordView = {
  name: string;
  version: string;
  status: string;
  data: Record<string, unknown>;
};
type WriteResult = { result: RecordView; receipt: { id: string } };
type ReportView = {
  name: string;
  columns: Array<{ label: string; fieldname: string }>;
  rows: Array<{ cells: Array<{ value?: string; rawValue?: unknown }> }>;
  filterValues?: Record<string, unknown>;
};
type CsvView = { filename: string; mimeType: string; content: string };

const write = (value: unknown) => value as WriteResult;
const YEAR = {
  fromDate: '2026-01-01',
  toDate: '2026-12-31',
};
const YEARLY = {
  basedOn: 'Until Date',
  toDate: '2026-12-31',
  count: 1,
  periodicity: 'Yearly',
};

function cents(value: unknown) {
  const text = String(value ?? '')
    .replace(/[^0-9.-]/g, '')
    .trim();
  if (!text || text === '-' || text === '.') return 0;
  const negative = text.startsWith('-');
  const [whole = '0', fraction = ''] = text.replace(/^-/, '').split('.');
  const amount = Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
  return negative ? -amount : amount;
}

function csvCell(value: unknown) {
  let text = String(value ?? '');
  if (/^[=+@\t\r]/.test(text) || /^-\D/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

function assertCsvParity(report: ReportView, csv: CsvView, name: string) {
  assert.equal(csv.filename, name + '.csv');
  assert.equal(csv.mimeType, 'text/csv;charset=utf-8');
  const lines = csv.content.trimEnd().split('\r\n');
  assert.equal(lines.length, report.rows.length + 1);
  assert.equal(
    lines[0],
    report.columns.map((column) => csvCell(column.label || column.fieldname)).join(','),
  );
  report.rows.forEach((row, index) => {
    assert.equal(
      lines[index + 1],
      row.cells.map((cell) => csvCell(cell.value)).join(','),
      `${name} CSV row ${index} must match report.run`,
    );
  });
}

function cell(
  report: ReportView,
  row: ReportView['rows'][number],
  fieldname: string,
) {
  const index = report.columns.findIndex((column) => column.fieldname === fieldname);
  assert.ok(index >= 0, `missing column ${fieldname}`);
  return row.cells[index];
}

function rowNamed(report: ReportView, name: string) {
  const row = report.rows.find(
    (item) => item.cells?.[0]?.rawValue === name || item.cells?.[0]?.value === name,
  );
  assert.ok(row, `missing report row ${name}: ${report.rows.map((item) => item.cells?.[0]?.value).join(' | ')}`);
  return row;
}

function periodDebitCredit(report: ReportView, name: string) {
  const cells = rowNamed(report, name).cells;
  return { debit: cents(cells[3]?.rawValue ?? cells[3]?.value), credit: cents(cells[4]?.rawValue ?? cells[4]?.value) };
}

function amount(report: ReportView, name: string) {
  const cells = rowNamed(report, name).cells;
  return cents(cells[1]?.rawValue ?? cells[1]?.value);
}

async function postJournal(
  engine: Awaited<ReturnType<typeof createEngine>>,
  key: string,
  date: string,
  lines: Array<[string, string, string]>,
) {
  const created = write(
    await engine.call(bookkeeper, 'document.create', {
      schema: 'JournalEntry',
      data: {
        entryType: 'Journal Entry',
        date,
        accounts: lines.map(([account, debit, credit]) => ({
          account,
          debit,
          credit,
        })),
      },
      idempotencyKey: key,
    }),
  );
  return write(
    await engine.call(bookkeeper, 'document.submit', {
      schema: 'JournalEntry',
      name: created.result.name,
      expectedVersion: created.result.version,
      idempotencyKey: key + '-submit',
    }),
  );
}

async function seed(
  engine: Awaited<ReturnType<typeof createEngine>>,
) {
  await engine.call(admin, 'company.configure', setup);
  await postJournal(engine, 'e6-opening', '2026-01-01', [
    ['Test Bank', '10.00', '0'],
    ['Capital Stock', '0', '10.00'],
  ]);
  await postJournal(engine, 'e6-capital', '2026-01-15', [
    ['Test Bank', '1000.00', '0'],
    ['Capital Stock', '0', '1000.00'],
  ]);
  await postJournal(engine, 'e6-revenue', '2026-03-01', [
    ['Accounts Receivable', '250.50', '0'],
    ['Service Revenue', '0', '250.50'],
  ]);
  await postJournal(engine, 'e6-expense', '2026-03-10', [
    ['Office Expenses', '40.10', '0'],
    ['Test Bank', '0', '40.10'],
  ]);
  await postJournal(engine, 'e6-credit', '2026-03-15', [
    ['Service Revenue', '25.00', '0'],
    ['Accounts Receivable', '0', '25.00'],
  ]);
  await postJournal(engine, 'e6-cents', '2026-03-20', [
    ['Test Bank', '0.10', '0'],
    ['Capital Stock', '0', '0.10'],
  ]);
  const cancelled = await postJournal(engine, 'e6-cancel', '2026-04-01', [
    ['Test Bank', '50.00', '0'],
    ['Capital Stock', '0', '50.00'],
  ]);
  await engine.call(admin, 'document.cancel', {
    schema: 'JournalEntry',
    name: cancelled.result.name,
    expectedVersion: cancelled.result.version,
    reason: 'Fixture reversal',
    idempotencyKey: 'e6-cancel-reason',
  });
  await postJournal(engine, 'e6-year-end', '2026-12-31', [
    ['Test Bank', '5.00', '0'],
    ['Capital Stock', '0', '5.00'],
  ]);
  return { cancelledName: cancelled.result.name };
}

function dump(file: string) {
  const db = new Database(file);
  try {
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    const data: Record<string, unknown> = {};
    for (const { name } of tables)
      data[name] = db.prepare(`SELECT * FROM "${name}"`).all();
    return JSON.stringify(data);
  } finally {
    db.close();
  }
}

test('strict report filters refuse unknown names, types, values and date ranges', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e6-filters-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    await assert.rejects(
      () =>
        engine.call(reader, 'report.run', {
          report: 'GeneralLedger',
          filters: { notAFilter: 'x' },
        }),
      (error: Error & { status?: number; code?: string }) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'invalid_filter');
        return true;
      },
    );
    await assert.rejects(
      () =>
        engine.call(reader, 'report.run', {
          report: 'GeneralLedger',
          filters: { groupBy: 'unknown-group' },
        }),
      /invalid_filter|Invalid option/i,
    );
    await assert.rejects(
      () =>
        engine.call(reader, 'report.run', {
          report: 'GeneralLedger',
          filters: { fromDate: 'not-a-date' },
        }),
      (error: Error & { status?: number; code?: string }) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'invalid_date');
        return true;
      },
    );
    await assert.rejects(
      () =>
        engine.call(reader, 'report.run', {
          report: 'GeneralLedger',
          filters: { fromDate: '2026-01-01T00:00:00' },
        }),
      /invalid_date|date/i,
    );
    await assert.rejects(
      () =>
        engine.call(reader, 'report.run', {
          report: 'GeneralLedger',
          filters: { fromDate: '2026-02-31' },
        }),
      /invalid_date|date/i,
    );
    await assert.rejects(
      () =>
        engine.call(reader, 'report.run', {
          report: 'GeneralLedger',
          filters: { fromDate: '2026-12-31', toDate: '2026-01-01' },
        }),
      (error: Error & { status?: number; code?: string }) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'invalid_date');
        assert.match(error.message, /range|interval|before/i);
        return true;
      },
    );
    await assert.rejects(
      () =>
        engine.call(reader, 'report.run', {
          report: 'GeneralLedger',
          filters: { reverted: 'yes' },
        }),
      /invalid_filter|Check|boolean/i,
    );
    await assert.rejects(
      () =>
        engine.call(reader, 'report.run', {
          report: 'ProfitAndLoss',
          filters: { ...YEARLY, count: '1' },
        }),
      /invalid_filter|Int|integer/i,
    );
    await assert.rejects(
      () =>
        engine.call(reader, 'report.export', {
          report: 'GeneralLedger',
          filters: { party: 12 },
        }),
      /invalid_filter|string/i,
    );
    await assert.rejects(
      () =>
        engine.call(reader, 'report.run', {
          report: 'GeneralLedger',
          filters: { fromDate: '2026-12-31' },
        }),
      (error: Error & { status?: number; code?: string }) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'invalid_date');
        assert.match(error.message, /range|interval|before/i);
        return true;
      },
    );
    await assert.rejects(
      () =>
        engine.call(reader, 'report.run', {
          report: 'ProfitAndLoss',
          filters: { basedOn: 'Fiscal Year', fromYear: 2027, toYear: 2026 },
        }),
      (error: Error & { status?: number; code?: string }) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'invalid_date');
        return true;
      },
    );
    const fiscal = (await engine.call(reader, 'report.run', {
      report: 'ProfitAndLoss',
      filters: {
        basedOn: 'Fiscal Year',
        fromYear: 2026,
        toYear: 2026,
        periodicity: 'Yearly',
      },
    })) as ReportView;
    assert.equal(fiscal.filterValues?.basedOn, 'Fiscal Year');
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('reads do not write accounting, audit or receipt rows', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e6-pure-'));
  const file = path.join(dir, 'books.sqlite');
  const engine = await createEngine(file);
  try {
    await seed(engine);
    const before = dump(file);
    for (const action of [
      ['company.status', {}],
      ['schema.list', {}],
      ['report.list', {}],
      ['period.list', {}],
      ['audit.list', {}],
      ['document.list', { schema: 'JournalEntry', limit: 200 }],
      ['document.list', { schema: 'AccountingLedgerEntry', limit: 200 }],
      ['report.run', { report: 'GeneralLedger', filters: YEAR }],
      ['report.run', { report: 'TrialBalance', filters: YEAR }],
      ['report.run', { report: 'ProfitAndLoss', filters: YEARLY }],
      ['report.run', { report: 'BalanceSheet', filters: YEARLY }],
      ['report.export', { report: 'GeneralLedger', filters: YEAR }],
    ] as const)
      await engine.call(reader, action[0], action[1]);
    const journals = (await engine.call(reader, 'document.list', {
      schema: 'JournalEntry',
    })) as { records: RecordView[] };
    if (journals.records[0])
      await engine.call(reader, 'document.get', {
        schema: 'JournalEntry',
        name: journals.records[0].name,
      });
    assert.equal(dump(file), before);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('independent ledger totals and report or CSV parity hold across rounding and cancel', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e6-fixture-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    const { cancelledName } = await seed(engine);
    const ledger = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 200,
    })) as { records: RecordView[] };
    const live = ledger.records.filter((row) => !row.data.reverted && !row.data.reverts);
    for (const row of live) {
      assert.equal(typeof row.data.debit, 'string');
      assert.equal(typeof row.data.credit, 'string');
      assert.match(String(row.data.debit), /^\d+\.\d+$/);
      assert.match(String(row.data.credit), /^\d+\.\d+$/);
    }
    const byAccount = new Map<string, { debit: number; credit: number }>();
    for (const row of live) {
      const account = String(row.data.account);
      const current = byAccount.get(account) || { debit: 0, credit: 0 };
      current.debit += cents(row.data.debit);
      current.credit += cents(row.data.credit);
      byAccount.set(account, current);
    }
    assert.deepEqual(byAccount.get('Test Bank'), { debit: 101510, credit: 4010 });
    assert.deepEqual(byAccount.get('Capital Stock'), { debit: 0, credit: 101510 });
    assert.deepEqual(byAccount.get('Accounts Receivable'), { debit: 25050, credit: 2500 });
    assert.deepEqual(byAccount.get('Service Revenue'), { debit: 2500, credit: 25050 });
    assert.deepEqual(byAccount.get('Office Expenses'), { debit: 4010, credit: 0 });
    const expectedDebit = [...byAccount.values()].reduce((sum, item) => sum + item.debit, 0);
    const expectedCredit = [...byAccount.values()].reduce((sum, item) => sum + item.credit, 0);
    assert.equal(expectedDebit, expectedCredit);
    assert.equal(expectedDebit, 133070);
    assert.ok(
      !live.some((row) => cents(row.data.debit) === 5000 || cents(row.data.credit) === 5000),
      'cancelled 50.00 journal must not remain in the live ledger',
    );

    const reports = [
      ['GeneralLedger', YEAR],
      ['TrialBalance', YEAR],
      ['ProfitAndLoss', YEARLY],
      ['BalanceSheet', YEARLY],
    ] as const;
    const gl = (await engine.call(reader, 'report.run', {
      report: 'GeneralLedger',
      filters: YEAR,
    })) as ReportView;
    for (const [name, filters] of reports) {
      const report = (
        name === 'GeneralLedger'
          ? gl
          : await engine.call(reader, 'report.run', { report: name, filters })
      ) as ReportView;
      const csv = (await engine.call(reader, 'report.export', {
        report: name,
        filters,
      })) as CsvView;
      assertCsvParity(report, csv, name);
    }
    assert.ok(
      live.some(
        (row) =>
          row.data.account === 'Test Bank' &&
          cents(row.data.debit) === 500 &&
          String(row.data.date).startsWith('2026-12-31'),
      ),
      'live ledger includes the 5.00 posting on toDate',
    );
    const yearEnd = gl.rows.filter((row) => {
      const account = cell(gl, row, 'account');
      return (
        (account?.rawValue === 'Test Bank' || account?.value === 'Test Bank') &&
        cents(cell(gl, row, 'debit')?.rawValue ?? cell(gl, row, 'debit')?.value) === 500
      );
    });
    assert.equal(yearEnd.length, 1, 'General Ledger includes the toDate posting');

    const tb = (await engine.call(reader, 'report.run', {
      report: 'TrialBalance',
      filters: YEAR,
    })) as ReportView;
    assert.deepEqual(
      periodDebitCredit(tb, 'Test Bank'),
      { debit: 101510, credit: 4010 },
      'Trial Balance period includes postings on both fromDate and toDate',
    );
    assert.deepEqual(periodDebitCredit(tb, 'Capital Stock'), { debit: 0, credit: 101510 });
    assert.deepEqual(periodDebitCredit(tb, 'Service Revenue'), { debit: 2500, credit: 25050 });
    assert.deepEqual(periodDebitCredit(tb, 'Office Expenses'), { debit: 4010, credit: 0 });

    const pnl = (await engine.call(reader, 'report.run', {
      report: 'ProfitAndLoss',
      filters: YEARLY,
    })) as ReportView;
    assert.equal(amount(pnl, 'Service Revenue'), 22550);
    assert.equal(amount(pnl, 'Office Expenses'), 4010);
    assert.equal(amount(pnl, 'Service Revenue') - amount(pnl, 'Office Expenses'), 18540);
    const fiscal = (await engine.call(reader, 'report.run', {
      report: 'ProfitAndLoss',
      filters: {
        basedOn: 'Fiscal Year',
        fromYear: 2026,
        toYear: 2026,
        periodicity: 'Yearly',
      },
    })) as ReportView;
    assert.equal(amount(fiscal, 'Service Revenue'), 22550);
    assert.equal(amount(fiscal, 'Office Expenses'), 4010);

    const sheet = (await engine.call(reader, 'report.run', {
      report: 'BalanceSheet',
      filters: YEARLY,
    })) as ReportView;
    assert.equal(amount(sheet, 'Test Bank'), 97500);
    assert.equal(amount(sheet, 'Accounts Receivable'), 22550);
    assert.equal(amount(sheet, 'Capital Stock'), 101510);
    const assets = amount(sheet, 'Test Bank') + amount(sheet, 'Accounts Receivable');
    const equity = amount(sheet, 'Capital Stock');
    const netIncome = amount(pnl, 'Service Revenue') - amount(pnl, 'Office Expenses');
    assert.equal(
      assets - equity,
      18540,
      'open-year Balance Sheet omits current-year net income from equity',
    );
    assert.equal(assets - equity, netIncome);
    assert.ok(
      !sheet.rows.some((row) =>
        /net income|income summary|current year/i.test(String(row.cells[0]?.value ?? '')),
      ),
      'open-year Balance Sheet must not add a current-year earnings row',
    );

    const cancelledGl = (await engine.call(reader, 'report.run', {
      report: 'GeneralLedger',
      filters: { ...YEAR, reverted: true },
    })) as ReportView;
    const cancelledRows = cancelledGl.rows.filter((row) => {
      const reference = cell(cancelledGl, row, 'referenceName');
      return reference?.rawValue === cancelledName || reference?.value === cancelledName;
    });
    assert.ok(cancelledRows.length >= 2, `cancelled journal ${cancelledName} must appear on General Ledger`);
    const cancelledBank = cancelledRows.filter((row) => {
      const account = cell(cancelledGl, row, 'account');
      return account?.rawValue === 'Test Bank' || account?.value === 'Test Bank';
    });
    assert.ok(
      cancelledBank.some(
        (row) => cents(cell(cancelledGl, row, 'debit')?.rawValue ?? cell(cancelledGl, row, 'debit')?.value) === 5000,
      ),
      'cancelled General Ledger must show the 50.00 Test Bank debit',
    );
    assert.ok(
      cancelledBank.some(
        (row) => cents(cell(cancelledGl, row, 'credit')?.rawValue ?? cell(cancelledGl, row, 'credit')?.value) === 5000,
      ),
      'cancelled General Ledger must show the 50.00 Test Bank reverse',
    );
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('report filter projections roundtrip through run and CSV export with boolean checks', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e6-roundtrip-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await seed(engine);
    for (const [name, checkNames, window] of [
      ['GeneralLedger', ['reverted', 'ascending'], YEAR],
      ['TrialBalance', ['hideGroupAmounts'], YEAR],
      ['ProfitAndLoss', ['consolidateColumns', 'hideGroupAmounts'], YEARLY],
      ['BalanceSheet', ['consolidateColumns', 'hideGroupAmounts'], YEARLY],
    ] as const) {
      for (const checked of [undefined, false, true]) {
        const filters = checked === undefined ? {} : {
          ...window,
          ...Object.fromEntries(checkNames.map((key) => [key, checked])),
        };
        const report = (await engine.call(reader, 'report.run', {
          report: name, filters,
        })) as ReportView;
        for (const key of checkNames) {
          assert.equal(typeof report.filterValues?.[key], 'boolean', `${name}.${key}`);
          assert.equal(report.filterValues?.[key], checked ?? false);
        }
        const reused = (await engine.call(reader, 'report.run', {
          report: name, filters: report.filterValues,
        })) as ReportView;
        assert.deepEqual(reused.filterValues, report.filterValues);
        assert.deepEqual(reused.rows, report.rows);
        const csv = (await engine.call(reader, 'report.export', {
          report: name, filters: report.filterValues,
        })) as CsvView;
        assertCsvParity(report, csv, name);
      }
      // Public callers still must provide booleans, not engine-internal 0/1.
      for (const action of ['report.run', 'report.export'] as const) {
        for (const value of [0, 1, 'false', 'true']) {
          await assert.rejects(
            () => engine.call(reader, action, {
              report: name, filters: { ...window, [checkNames[0]]: value },
            }),
            /must be a boolean/,
          );
        }
      }
    }
    for (const name of ['ProfitAndLoss', 'BalanceSheet']) {
      const report = (await engine.call(reader, 'report.run', {
        report: name,
        filters: {
          basedOn: 'Fiscal Year', fromYear: 2026, toYear: 2026,
          periodicity: 'Yearly', hideGroupAmounts: true, consolidateColumns: false,
        },
      })) as ReportView;
      const csv = (await engine.call(reader, 'report.export', {
        report: name, filters: report.filterValues,
      })) as CsvView;
      assertCsvParity(report, csv, name);
    }
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
