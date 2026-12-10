import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Actor } from '../contracts';
import { createEngine } from '../engine.cjs';
import type { BankFeed, BankFeedBatch, BankFeedTransaction } from '../engine/plaid';

const admin: Actor = { id: 'test:admin', kind: 'human', role: 'admin', companyId: 'taikun' };
const reader: Actor = { ...admin, id: 'test:read', role: 'reader' };
const setup = {
  companyName: 'Feed Company', fullname: 'Test Admin', email: 'test@example.com',
  bankName: 'Test Bank', fiscalYearStart: '2026-01-01', fiscalYearEnd: '2026-12-31',
  idempotencyKey: 'bank-feed-setup',
};
const connection = {
  key: 'test-item-key', accountId: 'checking', bankAccount: 'Test Bank',
  startDate: '2026-01-01', label: 'Test Plaid',
};
const transaction = {
  account_id: 'checking', transaction_id: 'test-1', date: '2026-11-17',
  amount: 21.50, pending: false, iso_currency_code: 'USD', name: 'Test payment',
} satisfies BankFeedTransaction;

test('bank sync is authorized, atomic, duplicate-safe, and preserves the financial ledger', async () => {
  const cursors: (string | undefined)[] = [];
  let batch: BankFeedBatch = { cursor: 'cursor-initial', transactions: [], removed: [] };
  let rollBack = false;
  const feed = { ...connection, async pull(cursor) { cursors.push(cursor); return batch; } } satisfies BankFeed;
  const engine = await createEngine(':memory:', { bankFeed: feed, beforeCommit() {
    if (rollBack) throw new Error('test rollback');
  } });
  const sync = async (idempotencyKey: string) => (await engine.call(admin, 'bank.sync', { idempotencyKey })) as
    { result: { added: number; removed: number; updated: number; held: number } };
  const list = async (filter = {}) => (await engine.call(reader, 'bank.list', filter)) as
    { records: { amount: string; status: string; feedIssue: string | null }[]; total: number };
  try {
    await engine.call(admin, 'company.configure', setup);
    await assert.rejects(engine.call(reader, 'bank.sync', { idempotencyKey: 'test-reader' }), /role/i);
    assert.deepEqual(cursors, []);
    const ledger = () => engine.call(reader, 'document.list', { schema: 'AccountingLedgerEntry', limit: 1 });
    const before = await ledger();
    await engine.call(admin, 'bank.import', {
      bankAccount: 'Test Bank', format: 'csv', content: 'date,amount\n2026-11-17,-21.50\n',
      sourceLabel: 'statement.csv', idempotencyKey: 'bank-statement-sample',
    });
    batch = { ...batch, transactions: [
      transaction,
      { ...transaction, transaction_id: 'test-2', amount: -25 },
      { ...transaction, transaction_id: 'pending', pending: true },
      { ...transaction, transaction_id: 'other', account_id: 'other' },
    ] };
    rollBack = true;
    await assert.rejects(sync('first-feed-sync'), /test rollback/);
    assert.equal((await list()).total, 1);
    rollBack = false;
    const first = await sync('first-feed-sync');
    assert.deepEqual(cursors, [undefined, undefined], 'failed write did not advance cursor');
    assert.deepEqual(first.result, { added: 1, updated: 0, removed: 0, held: 1 });
    assert.deepEqual(await sync('first-feed-sync'), first);
    assert.equal(cursors.length, 2, 'idempotent replay did not contact Plaid');
    assert.deepEqual((await list({ status: 'review' })).records.map(({ amount }) => amount).sort(), ['-21.50', '25.00']);
    assert.equal((await list({ feedIssues: true })).total, 1);
    await engine.call(admin, 'bank.import', {
      bankAccount: 'Test Bank', format: 'csv', content: 'date,amount\n2026-11-17,25.00\n',
      sourceLabel: 'overlap.csv', idempotencyKey: 'bank-import-overlap',
    });
    assert.equal((await list({ status: 'review' })).total, 2);
    batch = { cursor: 'cursor-second', transactions: [], removed: ['test-2'] };
    assert.equal((await sync('remove-plaid-line')).result.removed, 1);
    assert.equal(cursors.at(-1), 'cursor-initial');
    assert.equal((await list({ status: 'review' })).total, 1);
    assert.deepEqual(await ledger(), before);
  } finally {
    await engine.close();
  }
});

test('server scheduler syncs an enabled account without a browser session', async () => {
  const feed = {
    ...connection,
    async pull() { return { cursor: 'automatic', transactions: [transaction], removed: [] }; },
  } satisfies BankFeed;
  const engine = await createEngine(':memory:', { bankFeed: feed, bankSyncIntervalMs: 60_000 });
  try {
    await engine.call(admin, 'company.configure', setup);
    for (let attempt = 0; attempt < 35; attempt += 1) {
      const response = await engine.call(reader, 'connections.status', {}) as {
        providers: { lastTrigger: string | null }[];
      };
      if (response.providers[0].lastTrigger === 'automatic') {
        const lines = await engine.call(reader, 'bank.list', { status: 'review' }) as { total: number };
        assert.equal(lines.total, 1);
        return;
      }
      await sleep(100);
    }
    assert.fail('Automatic sync did not record a successful checkpoint');
  } finally {
    await engine.close();
  }
});
