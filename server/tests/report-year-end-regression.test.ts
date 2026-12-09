/// <reference path="./better-sqlite3.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../engine.cjs';
import { Actor } from '../contracts';
import { cents } from '../engine/bank-parse';

const admin: Actor = {
  id: 'test:admin',
  role: 'admin',
  kind: 'human',
  companyId: 'taikun',
};
const reader: Actor = { ...admin, id: 'test:reader', role: 'reader' };
type Engine = Awaited<ReturnType<typeof createEngine>>;
type RecordView = { name: string; version: string; data: Record<string, unknown> };
type WriteResult = { result: RecordView };
type ReportView = {
  columns: Array<{ fieldname: string }>;
  rows: Array<{
    isGroup?: boolean;
    isEmpty?: boolean;
    cells: Array<{ rawValue: unknown }>;
  }>;
};

async function journal(
  engine: Engine,
  key: string,
  date: string,
  debit: string,
  credit: string,
  amount: string,
  submit = true,
) {
  const { result } = (await engine.call(admin, 'document.create', {
    schema: 'JournalEntry',
    data: {
      entryType: 'Journal Entry',
      date,
      accounts: [
        { account: debit, debit: amount, credit: '0' },
        { account: credit, debit: '0', credit: amount },
      ],
    },
    idempotencyKey: 'report-years-' + key,
  })) as WriteResult;
  if (!submit) return result;
  return (
    (await engine.call(admin, 'document.submit', {
      schema: 'JournalEntry',
      name: result.name,
      expectedVersion: result.version,
      idempotencyKey: 'report-years-' + key + '-submit',
    })) as WriteResult
  ).result;
}

function bucket(report: ReportView, account: string, prefix: string) {
  const row = report.rows.find((row) => row.cells[0]?.rawValue === account);
  assert.ok(row, `missing account ${account}`);
  return ['Debit', 'Credit'].map((side) => {
    const fieldname = prefix ? prefix + side : side.toLowerCase();
    const index = report.columns.findIndex((column) => column.fieldname === fieldname);
    assert.ok(index >= 0, `missing column ${fieldname}`);
    return BigInt(Math.round(Number(row.cells[index].rawValue) * 100));
  });
}

test('2024 and 2025 trial balances agree with the live ledger through each inclusive year end', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-report-years-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', {
      companyName: 'Report Test',
      fullname: 'Test Admin',
      email: 'test@example.com',
      bankName: 'Test Bank',
      fiscalYearStart: '2024-01-01',
      fiscalYearEnd: '2024-12-31',
      idempotencyKey: 'report-years-setup',
    });
    await journal(
      engine,
      'opening',
      '2023-12-31',
      'Test Bank',
      'Capital Stock',
      '100.00',
    );
    await journal(
      engine,
      'start-24',
      '2024-01-01',
      'Test Bank',
      'Capital Stock',
      '10.00',
    );
    await journal(
      engine,
      'end-24',
      '2024-12-31',
      'Test Bank',
      'Capital Stock',
      '20.00',
    );
    await journal(
      engine,
      'expense-24',
      '2024-12-31',
      'Office Expenses',
      'Test Bank',
      '3.25',
    );
    await journal(
      engine,
      'start-25',
      '2025-01-01',
      'Test Bank',
      'Capital Stock',
      '30.00',
    );
    await journal(
      engine,
      'end-25',
      '2025-12-31',
      'Office Expenses',
      'Test Bank',
      '4.75',
    );
    await journal(
      engine,
      'receivable-25',
      '2025-12-31',
      'Accounts Receivable',
      'Service Revenue',
      '7.10',
    );
    await journal(
      engine,
      'future',
      '2026-01-01',
      'Prepaid Expenses',
      'Test Bank',
      '999.00',
    );
    await journal(
      engine,
      'draft',
      '2024-12-31',
      'Test Bank',
      'Capital Stock',
      '123.00',
      false,
    );
    const cancelled = await journal(
      engine,
      'cancelled',
      '2024-12-31',
      'Test Bank',
      'Capital Stock',
      '500.00',
    );
    await engine.call(admin, 'document.cancel', {
      schema: 'JournalEntry',
      name: cancelled.name,
      expectedVersion: cancelled.version,
      reason: 'Regression fixture reversal',
      idempotencyKey: 'cancel-reversal',
    });
    const { records } = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 200,
    })) as { records: RecordView[] };
    const live = records
      .map((row) => row.data)
      .filter((row) => !row.reverted && !row.reverts);
    for (const [fromDate, toDate, bankOpening, bankPeriod, bankClosing] of [
      ['2024-01-01', '2024-12-31', [10000n, 0n], [3000n, 325n], [13000n, 325n]],
      ['2025-01-01', '2025-12-31', [13000n, 325n], [3000n, 475n], [16000n, 800n]],
      ['2024-12-31', '2024-12-31', [11000n, 0n], [2000n, 325n], [13000n, 325n]],
      ['2024-01-01', '9999-12-31', [10000n, 0n], [6000n, 100700n], [16000n, 100700n]],
    ] as const) {
      const report = (await engine.call(reader, 'report.run', {
        report: 'TrialBalance',
        filters: { fromDate, toDate },
      })) as ReportView;
      assert.deepEqual(bucket(report, 'Test Bank', 'opening'), bankOpening);
      assert.deepEqual(bucket(report, 'Test Bank', ''), bankPeriod);
      assert.deepEqual(bucket(report, 'Test Bank', 'closing'), bankClosing);
      const expectedAccounts = new Set(
        live
          .filter((row) => String(row.date).slice(0, 10) <= toDate)
          .map((row) => String(row.account)),
      );
      const leaves = report.rows.filter((row) => !row.isGroup && !row.isEmpty);
      assert.deepEqual(
        new Set(leaves.map((row) => String(row.cells[0].rawValue))),
        expectedAccounts,
      );
      for (const account of expectedAccounts) {
        const sums = [
          [0n, 0n],
          [0n, 0n],
          [0n, 0n],
        ];
        for (const row of live.filter((row) => row.account === account)) {
          const date = String(row.date).slice(0, 10);
          if (date > toDate) continue;
          const index = date < fromDate ? 0 : 1;
          for (const [side, field] of ['debit', 'credit'].entries()) {
            const amount = cents(String(row[field]));
            sums[index][side] += amount;
            sums[2][side] += amount;
          }
        }
        for (const [index, prefix] of ['opening', '', 'closing'].entries()) {
          assert.deepEqual(
            bucket(report, account, prefix),
            sums[index],
            `${account} ${prefix} ${toDate}`,
          );
        }
      }
      // Each hierarchy rollup must obey opening + period = closing too.
      for (const row of report.rows.filter((row) => !row.isEmpty)) {
        const account = String(row.cells[0].rawValue);
        const opening = bucket(report, account, 'opening');
        const period = bucket(report, account, '');
        assert.deepEqual(
          bucket(report, account, 'closing'),
          opening.map((value, i) => value + period[i]),
        );
      }
      for (const prefix of ['opening', '', 'closing']) {
        const totals = [...expectedAccounts].reduce(
          (total, account) => {
            const values = bucket(report, account, prefix);
            return total.map((value, i) => value + values[i]);
          },
          [0n, 0n],
        );
        assert.equal(
          totals[0],
          totals[1],
          `${prefix} debits and credits balance at ${toDate}`,
        );
      }
    }
    const empty = (await engine.call(reader, 'report.run', {
      report: 'TrialBalance',
      filters: { fromDate: '2022-01-01', toDate: '2022-12-31' },
    })) as ReportView;
    assert.equal(
      empty.rows.length,
      0,
      'future-only accounts must not create historical rows',
    );
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
