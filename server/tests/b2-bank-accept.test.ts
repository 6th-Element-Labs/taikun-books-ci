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
      'b2-jrnl-1',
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
    })) as { result?: { lines: Array<{ name: string }> }; lines?: Array<{ name: string }> };
    const lineName = imported.lines?.[0]?.name || imported.result?.lines[0].name;
    const suggested = (await engine.call(reader, 'bank.suggest', {
      name: lineName,
    })) as { candidates: Array<{ name: string }> };
    assert.ok(suggested.candidates.some((c) => c.name === journal.result.name));
    await engine.call(bookkeeper, 'bank.match', {
      name: lineName,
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
    await postJournal(
      engine,
      'b2-seed-1',
      '2026-01-02',
      ['Office Expenses', '10.00'],
      ['Test Bank', '10.00'],
    );
    const before = (await engine.call(reader, 'report.run', {
      report: 'TrialBalance',
      filters: { fromDate: '2026-01-01', toDate: '2026-12-31' },
    })) as { rows: unknown[] };
    const imported = (await engine.call(bookkeeper, 'bank.import', {
      bankAccount: 'Test Bank',
      format: 'csv',
      sourceLabel: 'e.csv',
      content: 'date,amount,fitid\n2026-03-04,-12.00,fit-e\n',
      idempotencyKey: 'b2-imp-e',
    })) as { result?: { lines: Array<{ name: string }> }; lines?: Array<{ name: string }> };
    const lineName = imported.lines?.[0]?.name || imported.result?.lines[0].name;
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'bank.exclude', {
          name: lineName,
          idempotencyKey: 'b2-ex-bad',
        }),
      /reason/i,
    );
    await engine.call(bookkeeper, 'bank.exclude', {
      name: lineName,
      reason: 'Personal coffee. Not a company cost.',
      idempotencyKey: 'b2-excl-1',
    });
    const after = (await engine.call(reader, 'report.run', {
      report: 'TrialBalance',
      filters: { fromDate: '2026-01-01', toDate: '2026-12-31' },
    })) as { rows: unknown[] };
    assert.deepEqual(after.rows, before.rows);
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'bank.include', {
          name: lineName,
          reason: 'Put it back in review.',
          idempotencyKey: 'b2-in-bk',
        }),
      (error: Error & { status?: number }) => error.status === 403,
    );
    const included = (await engine.call(admin, 'bank.include', {
      name: lineName,
      reason: 'Put it back in review.',
      idempotencyKey: 'b2-incl-1',
    })) as { status?: string; result?: { status: string } };
    assert.equal(included.status || included.result?.status, 'review');
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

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
    })) as { result?: { lines: Array<{ name: string }> }; lines?: Array<{ name: string }> };
    const lineName = imported.lines?.[0]?.name || imported.result?.lines[0].name;
    const added = (await engine.call(bookkeeper, 'bank.add', {
      name: lineName,
      kind: 'journal',
      categoryAccount: 'Office Expenses',
      idempotencyKey: 'b2-add-1',
    })) as {
      status?: string;
      documentSchema?: string;
      documentName?: string;
      result?: { status: string; documentSchema: string; documentName: string };
    };
    const body = added.result || added;
    assert.equal(body.status, 'added');
    assert.equal(body.documentSchema, 'JournalEntry');
    const ledger = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 200,
    })) as { records: Array<{ data: Record<string, unknown> }> };
    const live = ledger.records.filter((row) => !row.data.reverted && !row.data.reverts);
    const byAccount = new Map<string, { debit: bigint; credit: bigint }>();
    for (const row of live) {
      const account = String(row.data.account);
      const cur = byAccount.get(account) || { debit: 0n, credit: 0n };
      cur.debit += cents(String(row.data.debit || '0.00'));
      cur.credit += cents(String(row.data.credit || '0.00'));
      byAccount.set(account, cur);
    }
    assert.deepEqual(byAccount.get('Office Expenses'), { debit: 4000n, credit: 0n });
    assert.deepEqual(byAccount.get('Test Bank'), { debit: 0n, credit: 4000n });
    const version = (await engine.call(reader, 'document.get', {
      schema: 'JournalEntry',
      name: body.documentName,
    })) as { version: string };
    await engine.call(admin, 'document.cancel', {
      schema: 'JournalEntry',
      name: body.documentName,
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

test('owner draw, owner contribution and owner-paid cost post to equity, not profit and loss', async () => {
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
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'bank.add', {
          kind: 'journal',
          funding: 'owner',
          categoryAccount: 'Office Expenses',
          amount: '1.005',
          date: '2026-04-03',
          idempotencyKey: 'b2-add-owner-bad',
        }),
      /amount|decimal/i,
    );
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'bank.add', {
          kind: 'journal',
          funding: 'owner',
          categoryAccount: 'Office Expenses',
          amount: '0.00',
          date: '2026-04-03',
          idempotencyKey: 'b2-add-owner-zero',
        }),
      /amount|zero/i,
    );
    await engine.call(bookkeeper, 'bank.add', {
      kind: 'journal',
      funding: 'owner',
      categoryAccount: 'Office Expenses',
      amount: '40.00',
      date: '2026-04-03',
      payee: 'Staples',
      idempotencyKey: 'b2-add-owner-paid',
    });
    const pnl = (await engine.call(reader, 'report.run', {
      report: 'ProfitAndLoss',
      filters: {
        basedOn: 'Until Date',
        toDate: '2026-12-31',
        count: 1,
        periodicity: 'Yearly',
      },
    })) as { rows: unknown };
    const names = JSON.stringify(pnl);
    assert.doesNotMatch(names, /Owner Draws|Owner Contributions/);
    assert.match(names, /Office Expenses/);
    const ledger = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 200,
    })) as { records: Array<{ data: Record<string, unknown> }> };
    const live = ledger.records.filter((row) => !row.data.reverted && !row.data.reverts);
    const leftover = (await engine.call(reader, 'bank.list', { status: 'review' })) as {
      total: number;
    };
    assert.equal(leftover.total, 0);
    const contrib = live.filter((row) => row.data.account === 'Owner Contributions');
    const draws = live.filter((row) => row.data.account === 'Owner Draws');
    assert.ok(contrib.some((row) => cents(String(row.data.credit || '0.00')) === 20000n));
    assert.ok(contrib.some((row) => cents(String(row.data.credit || '0.00')) === 4000n));
    assert.ok(draws.some((row) => cents(String(row.data.debit || '0.00')) === 7500n));
    assert.ok(
      !live.some(
        (row) =>
          row.data.account === 'Owner Draws' && cents(String(row.data.credit || '0.00')) !== 0n,
      ),
    );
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
    })) as { result?: { lines: Array<{ name: string }> }; lines?: Array<{ name: string }> };
    const lineName = imported.lines?.[0]?.name || imported.result?.lines[0].name;
    await assert.rejects(
      () =>
        engine.call(reader, 'bank.add', {
          name: lineName,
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
