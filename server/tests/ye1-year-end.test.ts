/// <reference path="./better-sqlite3.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'os';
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
  idempotencyKey: 'ye1-setup',
};
type WriteResult = {
  result: { name?: string; version?: string; netIncome?: string; journalName?: string };
};
const write = (value: unknown) => value as WriteResult;
const YEARLY = {
  basedOn: 'Until Date',
  toDate: '2026-12-31',
  count: 1,
  periodicity: 'Yearly',
};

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

function liveByAccount(
  records: Array<{ data: Record<string, unknown> }>,
) {
  const byAccount = new Map<string, { debit: bigint; credit: bigint }>();
  for (const row of records.filter((item) => !item.data.reverted && !item.data.reverts)) {
    const account = String(row.data.account);
    const cur = byAccount.get(account) || { debit: 0n, credit: 0n };
    cur.debit += cents(String(row.data.debit || '0.00'));
    cur.credit += cents(String(row.data.credit || '0.00'));
    byAccount.set(account, cur);
  }
  return byAccount;
}

test('year-end posts net income to Retained Earnings and locks the year', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-ye1-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    await postJournal(
      engine,
      'ye1-exp-1',
      '2026-03-02',
      ['Office Expenses', '40.00'],
      ['Test Bank', '40.00'],
    );
    await postJournal(
      engine,
      'ye1-inc-1',
      '2026-06-15',
      ['Test Bank', '100.00'],
      ['Service Revenue', '100.00'],
    );
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'period.year_end', {
          yearEnd: '2026-12-31',
          reason: 'Close the first Taikun year.',
          idempotencyKey: 'ye1-bk-1',
        }),
      (error: Error & { status?: number }) => error.status === 403,
    );
    await assert.rejects(
      () =>
        engine.call(admin, 'period.year_end', {
          yearEnd: '2026-12-30',
          reason: 'Wrong year-end date.',
          idempotencyKey: 'ye1-bad-date',
        }),
      /fiscal year end/i,
    );
    const closed = write(
      await engine.call(admin, 'period.year_end', {
        yearEnd: '2026-12-31',
        reason: 'Close the first Taikun year.',
        idempotencyKey: 'ye1-close-1',
      }),
    );
    assert.equal(closed.result.netIncome, '60.00');
    const ledger = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 200,
    })) as { records: Array<{ data: Record<string, unknown> }> };
    const byAccount = liveByAccount(ledger.records);
    assert.deepEqual(byAccount.get('Office Expenses'), { debit: 4000n, credit: 4000n });
    assert.deepEqual(byAccount.get('Service Revenue'), { debit: 10000n, credit: 10000n });
    assert.deepEqual(byAccount.get('Retained Earnings'), { debit: 0n, credit: 6000n });
    const periods = (await engine.call(reader, 'period.list', {})) as Array<{ through: string }>;
    assert.ok(periods.some((row) => row.through === '2026-12-31'));
    await assert.rejects(
      () =>
        engine.call(admin, 'period.year_end', {
          yearEnd: '2026-12-31',
          reason: 'Close the first Taikun year again.',
          idempotencyKey: 'ye1-close-2',
        }),
      /already closed/i,
    );
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('profit and loss still shows operating profit after close; cancel restores equity', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-ye1-pnl-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', { ...setup, idempotencyKey: 'ye1-pnl-setup' });
    await postJournal(
      engine,
      'ye1-exp-2',
      '2026-03-02',
      ['Office Expenses', '40.00'],
      ['Test Bank', '40.00'],
    );
    await postJournal(
      engine,
      'ye1-inc-2',
      '2026-06-15',
      ['Test Bank', '100.00'],
      ['Service Revenue', '100.00'],
    );
    const closed = write(
      await engine.call(admin, 'period.year_end', {
        yearEnd: '2026-12-31',
        reason: 'Close for report checks.',
        idempotencyKey: 'ye1-close-pnl',
      }),
    );
    const pnl = (await engine.call(reader, 'report.run', {
      report: 'ProfitAndLoss',
      filters: YEARLY,
    })) as { rows: unknown };
    const names = JSON.stringify(pnl);
    assert.match(names, /Office Expenses/);
    assert.match(names, /Service Revenue/);
    assert.doesNotMatch(names, /Retained Earnings/);
    const tb = (await engine.call(reader, 'report.run', {
      report: 'TrialBalance',
      filters: { fromDate: '2026-01-01', toDate: '2026-12-31' },
    })) as { rows: unknown };
    const tbText = JSON.stringify(tb);
    assert.match(tbText, /Retained Earnings/);
    const journalName = closed.result.journalName as string;
    const version = (await engine.call(reader, 'document.get', {
      schema: 'JournalEntry',
      name: journalName,
    })) as { version: string };
    await engine.call(admin, 'document.cancel', {
      schema: 'JournalEntry',
      name: journalName,
      expectedVersion: version.version,
      reason: 'Wrong year-end. Close again.',
      idempotencyKey: 'ye1-cancel-1',
    });
    const after = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 200,
    })) as { records: Array<{ data: Record<string, unknown> }> };
    const byAccount = liveByAccount(after.records);
    assert.deepEqual(byAccount.get('Office Expenses'), { debit: 4000n, credit: 0n });
    assert.deepEqual(byAccount.get('Service Revenue'), { debit: 0n, credit: 10000n });
    assert.ok(
      !byAccount.get('Retained Earnings') ||
        (byAccount.get('Retained Earnings')!.debit === 0n &&
          byAccount.get('Retained Earnings')!.credit === 0n),
    );
    const again = write(
      await engine.call(admin, 'period.year_end', {
        yearEnd: '2026-12-31',
        reason: 'Close after cancel.',
        idempotencyKey: 'ye1-close-again',
      }),
    );
    assert.equal(again.result.netIncome, '60.00');
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
