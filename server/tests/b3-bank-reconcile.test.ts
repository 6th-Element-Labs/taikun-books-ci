/// <reference path="./better-sqlite3.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'os';
import path from 'node:path';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Server } from 'node:http';
import { createEngine } from '../engine.cjs';
import { AccountingEngine, Actor } from '../contracts';
import { createApplication } from '../application';
import { addCredential, ensureCredentials } from '../auth';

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

async function freePort() {
  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
    probe.on('error', reject);
  });
}

async function listen(engine: AccountingEngine, authFile: string) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = await new Promise<Server>((resolve) => {
    const s = createApplication({
      engine,
      authFile,
      webDir: path.resolve('web'),
      origin,
    }).listen(port, '127.0.0.1', () => resolve(s));
  });
  return { base: origin, server };
}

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
  })) as { result: { lines: Array<{ name: string }> } };
  return imported.result.lines[0].name;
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
          endingBalance: '-80.00',
          names: [name, name],
          idempotencyKey: 'b3-rec-dup',
        }),
      /unique|duplicate/i,
    );
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'bank.reconcile', {
          bankAccount: 'Test Bank',
          statementDate: '2026-03-31',
          endingBalance: '0.00',
          names: [name],
          idempotencyKey: 'b3-rec-bad',
        }),
      /0\.00|difference/i,
    );
    await engine.call(bookkeeper, 'bank.reconcile', {
      bankAccount: 'Test Bank',
      statementDate: '2026-03-31',
      endingBalance: '-40.00',
      names: [name],
      idempotencyKey: 'b3-rec-ok',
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
      idempotencyKey: 'b3-rec-01',
    });
    await engine.call(bookkeeper, 'bank.reconcile', {
      bankAccount: 'Test Bank',
      statementDate: '2026-04-30',
      endingBalance: '60.00',
      names: [second],
      idempotencyKey: 'b3-rec-02',
    });
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('HTTP and MCP accept the same bank add payload', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b3-http-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', { ...setup, idempotencyKey: 'b3-http-setup' });
    await ensureCredentials(dir);
    const tokenPath = await addCredential(dir, 'http:bookkeeper', 'bookkeeper', 'agent');
    const token = (await readFile(tokenPath, 'utf8')).trim();
    const first = await reviewLine(engine, 'b3-http-a', '2026-03-02', '-40.00', 'fit-http-a');
    const second = await reviewLine(engine, 'b3-http-b', '2026-03-03', '-15.00', 'fit-http-b');
    const { base, server } = await listen(engine, path.join(dir, 'auth.json'));
    const client = new Client({ name: 'b3-http', version: '1.0.0' });
    try {
      const http = await fetch(base + '/api/v1/operations/bank.add', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: first,
          kind: 'journal',
          categoryAccount: 'Office Expenses',
          idempotencyKey: 'b3-http-add',
        }),
      });
      assert.equal(http.status, 200);
      const httpBody = (await http.json()) as {
        result: { status: string; documentSchema: string };
      };
      assert.equal(httpBody.result.status, 'added');
      assert.equal(httpBody.result.documentSchema, 'JournalEntry');
      await client.connect(
        new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
          requestInit: { headers: { Authorization: 'Bearer ' + token } },
        }),
      );
      const mcp = await client.callTool({
        name: 'books_bank_add',
        arguments: {
          name: second,
          kind: 'journal',
          categoryAccount: 'Office Expenses',
          idempotencyKey: 'b3-mcp-add',
        },
      });
      assert.ok(!mcp.isError);
      const listed = (await engine.call(reader, 'bank.list', { status: 'added' })) as {
        total: number;
      };
      assert.equal(listed.total, 2);
    } finally {
      await client.close().catch(() => {});
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('opening balance, statement cutoff, deposits in transit, and monthly close stay tied to the ledger', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b3-close-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  const call = (action: Parameters<typeof engine.call>[1], args: Record<string, unknown>) =>
    engine.call(admin, action, args);
  async function deposit(date: string, amount: string, idempotencyKey: string) {
    const draft = (await call('document.create', {
      schema: 'JournalEntry', idempotencyKey,
      data: { entryType: 'Journal Entry', date, accounts: [
        { account: 'Test Bank', debit: amount, credit: '0' },
        { account: 'Owner Contributions', debit: '0', credit: amount },
      ] },
    })) as { result: { name: string; version: string } };
    await call('document.submit', {
      schema: 'JournalEntry', name: draft.result.name, expectedVersion: draft.result.version,
      idempotencyKey: idempotencyKey + '-post',
    });
    return draft.result.name;
  }

  try {
    await call('company.configure', setup);
    await deposit('2026-02-28', '250.00', 'b3-opening');
    const inTransit = await deposit('2026-03-31', '15.00', 'b3-transit');
    const futurePosting = await deposit('2026-04-03', '1.00', 'b3-future');
    const march = await reviewLine(engine, 'b3-closing-line', '2026-03-02', '-40.00', 'b3-march');
    const fakeCutoff = await reviewLine(engine, 'b3-early-line', '2026-03-31', '1.00', 'b3-early');
    await call('bank.add', {
      name: march, kind: 'journal', categoryAccount: 'Office Expenses', idempotencyKey: 'b3-march-add',
    });
    await call('bank.match', {
      name: fakeCutoff, schema: 'JournalEntry', documentName: futurePosting, idempotencyKey: 'b3-future-match',
    });
    const close = { through: '2026-03-31', reason: 'Approved month end', idempotencyKey: 'b3-march-close' };
    await assert.rejects(() => call('period.close', close), /require review or clearing/);
    const statement = {
      bankAccount: 'Test Bank', statementDate: '2026-03-31', statementReference: 'March bank statement',
      openingDate: '2026-02-28', openingBalance: '250.00', endingBalance: '210.00', names: [march],
      idempotencyKey: 'b3-march-reconcile',
    };
    await assert.rejects(
      () => call('bank.reconcile', { ...statement, names: [march, fakeCutoff], endingBalance: '211.00' }),
      /posting.*cutoff/,
    );
    const futureDraft = (await call('document.get', { schema: 'JournalEntry', name: futurePosting })) as { version: string };
    await call('document.cancel', {
      schema: 'JournalEntry', name: futurePosting, expectedVersion: futureDraft.version,
      reason: 'Correct duplicate statement line', idempotencyKey: 'b3-future-cancel',
    });
    await call('bank.exclude', { name: fakeCutoff, reason: 'Bank corrected a duplicate line', idempotencyKey: 'b3-future-exclude' });
    await assert.rejects(
      () => call('bank.reconcile', { ...statement, openingBalance: '249.00' }),
      /opening must match/,
    );
    const { result: marchResult } = (await call('bank.reconcile', statement)) as {
      result: { ledgerBalance: string; outstandingTotal: string; outstanding: Array<{ referenceName: string }> };
    };
    assert.equal(marchResult.ledgerBalance, '225.00');
    assert.equal(marchResult.outstandingTotal, '15.00');
    assert.equal(marchResult.outstanding[0].referenceName, inTransit);
    await assert.rejects(
      () => call('bank.reconcile', { ...statement, statementDate: '2026-03-30', idempotencyKey: 'b3-old-statement' }),
      /after the last approved statement/,
    );
    await call('period.close', close);
    const april = await reviewLine(engine, 'b3-april-line', '2026-04-02', '15.00', 'b3-april');
    await call('bank.match', { name: april, schema: 'JournalEntry', documentName: inTransit, idempotencyKey: 'b3-transit-clears' });
    await assert.rejects(
      () => call('bank.reconcile', {
        bankAccount: 'Test Bank', statementDate: '2026-04-01', endingBalance: '225.00', names: [april],
        idempotencyKey: 'b3-april-early',
      }),
      /on or before the statement date/,
    );
    const { result: aprilResult } = (await call('bank.reconcile', {
      bankAccount: 'Test Bank', statementDate: '2026-04-30', endingBalance: '225.00', names: [april],
      idempotencyKey: 'b3-april-reconcile',
    })) as { result: { beginningBalance: string; outstandingTotal: string } };
    assert.equal(aprilResult.beginningBalance, '210.00');
    assert.equal(aprilResult.outstandingTotal, '0.00');
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
