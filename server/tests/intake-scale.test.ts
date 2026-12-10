import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import type { Action, AccountingEngine, Actor } from '../contracts';
import { createApplication } from '../application';
import { createEngine, type EngineOptions } from '../engine.cjs';
import { parseReceipt } from '../engine/extract-receipt';
import { operationResultSchema } from '../operation-results';

const owner: Actor = { id: 'owner', role: 'admin', kind: 'human', companyId: 'taikun' };
async function setUp(engine: AccountingEngine, actor = owner) {
  await engine.call(actor, 'company.configure', {
    companyName: 'Independent Book ' + actor.companyId, fullname: 'Fixture Owner',
    email: 'fixture@example.com', bankName: 'Test Bank', fiscalYearStart: '2026-01-01',
    fiscalYearEnd: '2026-12-31', idempotencyKey: 'setup-fixture-book',
  });
}

function mail(index: number, status = 'unpaid', invoice = 'F-' + index, total = '125.00') {
  return Buffer.from([
    'From: fixture@example.com', 'To: books@taikunai.com', 'Subject: Fictional invoice ' + index,
    'Message-ID: <fixture-' + index + '@example.com>', 'Content-Type: text/plain', '',
    'Vendor: Fixture Vendor', 'Invoice date: 2026-02-15', 'Due date: 2026-03-10',
    'Invoice number: ' + invoice, 'Currency: USD', 'Total: ' + total, 'Payment status: ' + status,
  ].join('\r\n'));
}

type Draft = { id: string; updated: string; status: string; invoiceNumber: string; postedName: string };
type Receipt<T> = { result: T };

async function withBook(options: EngineOptions, run: (engine: AccountingEngine, dbPath: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-intake-proof-'));
  const dbPath = path.join(dir, 'books.sqlite');
  const engine = await createEngine(dbPath, options);
  try {
    await setUp(engine);
    await run(engine, dbPath);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('capture commits before acknowledgement, replays a mailbox cursor and keeps the ledger responsive', async () => {
  const docs = Array.from({ length: 24 }, (_, position) => ({
    id: String(position + 1), epoch: '7', raw: mail(position + 1, 'unpaid', 'D-' + position, String(position + 10) + '.00'),
  }));
  const epochs: Array<string | undefined> = [];
  let acknowledgements = 0;
  let failCommit = false;
  let failAck = true;
  let delay = true;
  let unblock!: () => void;
  let extracting!: () => void;
  const releasing = new Promise<void>((resolve) => { unblock = resolve; });
  const started = new Promise<void>((resolve) => { extracting = resolve; });
  const options: EngineOptions = {
    mailbox: {
      configured: true,
      sourceKey: 'fixture-subscription',
      async fetchUnseen() { throw new Error('Cursor should take precedence'); },
      async fetchSince(cursor) {
        epochs.push(cursor?.uid);
        return { epoch: '7', messages: docs.filter(({ id }) => Number(id) > Number(cursor?.uid || 0)).slice(0, 12) };
      },
      async acknowledge(rows) {
        if (!rows.length) return;
        acknowledgements += rows.length;
        if (failAck) {
          failAck = false;
          throw new Error('Transient provider error');
        }
      },
    },
    async beforeCommit() {
      if (failCommit) {
        failCommit = false;
        throw new Error('Interrupted capture');
      }
    },
    async extractDocument(source) {
      if (delay) {
        extracting();
        await releasing;
      }
      return parseReceipt(typeof source === 'string' ? source : source.text);
    },
  };
  await withBook(options, async (engine, dbPath) => {
    failCommit = true;
    await assert.rejects(engine.call(owner, 'mail.poll', { idempotencyKey: 'interrupted-capture' }), /Interrupted capture/);
    assert.equal(acknowledgements, 0);
    assert.equal((await engine.call(owner, 'mail.list', {}) as { total: number }).total, 0);
    const first = engine.call(owner, 'mail.poll', { idempotencyKey: 'first-replayed-capture' });
    try {
      await started;
      const check = await engine.call(owner, 'company.status', {}) as { configured: boolean };
      assert.equal(check.configured, true);
      const original = await engine.call(owner, 'mail.intake.original', { messageId: '<fixture-1@example.com>' }) as { contentBase64: string };
      assert.deepEqual(Buffer.from(original.contentBase64, 'base64'), docs[0].raw);
    } finally {
      delay = false;
      unblock();
    }
    const result = await first as Receipt<{ stored: number }>;
    assert.equal(result.result.stored, 12);
    await engine.call(owner, 'mail.poll', { idempotencyKey: 'second-bounded-capture' });
    const repeat = await engine.call(owner, 'mail.poll', { idempotencyKey: 'second-bounded-capture' }) as Receipt<{ stored: number }>;
    assert.equal(repeat.result.stored, 12);
    assert.deepEqual(epochs, [undefined, undefined, '12']);
    // First ACK attempt failed. The next capture retried it along with the new batch.
    assert.equal(acknowledgements, 36);
    assert.equal((await engine.call(owner, 'expense.draft.list', {}) as { total: number }).total, 24);
    const inspect = new Database(dbPath);
    try {
      assert.equal((inspect.prepare('SELECT count(*) AS n FROM TBMailAck').get() as { n: number }).n, 0);
      assert.equal((inspect.prepare('SELECT count(*) AS n FROM TBMailIntake WHERE state = ?').get('ready') as { n: number }).n, 24);
    } finally {
      inspect.close();
    }
  });
});

test('bank matching records two partial allocations, paper evidence links to the same bill, and batch approval respects policy', async () => {
  const messages = [mail(1)];
  await withBook({ mailbox: {
    configured: true,
    async fetchUnseen() { return messages.splice(0).map((raw) => ({ id: 'fixture', raw })); },
  } }, async (engine) => {
    async function checked(action: Action, args: Record<string, unknown>) {
      const response = await engine.call(owner, action, args);
      assert.doesNotThrow(() => operationResultSchema(action).parse(response), action);
      return response;
    }
    await checked('mail.poll', { idempotencyKey: 'bill-mail-initial' });
    const getDrafts = async () => (await checked('expense.draft.list', {}) as { records: Draft[] }).records;
    const initial = (await getDrafts())[0];
    const bill = (await checked('expense.draft.accept', {
      id: initial.id, expectedUpdated: initial.updated, idempotencyKey: 'initial-bill-approve',
    }) as Receipt<Draft>).result;
    const lines = (await checked('bank.import', {
      bankAccount: 'Test Bank', format: 'csv', sourceLabel: 'Fictional bank statement',
      content: 'date,amount,payee,fitid\n2026-03-01,-40.00,Fixture Vendor,half\n2026-03-03,-85.00,Fixture Vendor,remainder\n',
      idempotencyKey: 'import-bill-payments',
    }) as Receipt<{ lines: Array<{ name: string }> }>).result.lines;
    async function apply(line: string, key: string) {
      const { candidates } = await checked('bank.bill.list', { name: line, search: 'Fixture' }) as {
        candidates: Array<{ name: string; expectedVersion: string }>;
      };
      assert.equal(candidates[0]?.name, bill.postedName);
      const args = { name: line, billName: bill.postedName, expectedVersion: candidates[0].expectedVersion, idempotencyKey: key };
      const applied = await checked('bank.bill.apply', args);
      assert.deepEqual(await checked('bank.bill.apply', args), applied);
    }
    async function balance() {
      return (await checked('report.run', { report: 'AgedPayables', filters: { asOf: '2026-03-31' } }) as {
        reconciliation: { ledgerTotal: string };
      }).reconciliation.ledgerTotal;
    }
    await apply(lines[0].name, 'apply-withdrawal-one');
    assert.equal(await balance(), '85.00');
    await apply(lines[1].name, 'apply-withdrawal-two');
    assert.equal(await balance(), '0.00');
    messages.push(mail(2, 'paid', 'F-1'));
    await checked('mail.poll', { idempotencyKey: 'paid-proof-mail' });
    const paid = (await getDrafts()).find((draft) => draft.id !== initial.id)!;
    const review = await checked('expense.draft.preview', { id: paid.id }) as { existingBill: { name: string } };
    assert.equal(review.existingBill.name, bill.postedName);
    await checked('expense.draft.linkBill', {
      id: paid.id, expectedUpdated: paid.updated, billName: bill.postedName, idempotencyKey: 'attach-payment-evidence',
    });
    assert.equal(await balance(), '0.00');
    await checked('expense.bill.rule.save', {
      supplier: 'Fixture Vendor', category: 'Office Expenses', maximum: '100.00', expectedUpdated: null,
      idempotencyKey: 'approval-rule-initial',
    });
    messages.push(mail(3, 'unpaid', 'F-3', '40.00'), mail(4, 'unpaid', 'F-4', '60.00'), mail(5, 'unpaid', 'F-5', '120.00'));
    await checked('mail.poll', { idempotencyKey: 'batch-ready-bills' });
    const batch = await checked('expense.bill.batch.list', {}) as {
      records: Array<{ id: string; expectedUpdated: string; ruleUpdated: string }>;
    };
    assert.equal(batch.records.length, 2);
    const selected = batch.records.map(({ id, expectedUpdated, ruleUpdated }) => ({ id, expectedUpdated, ruleUpdated }));
    await checked('expense.bill.batch.approve', { selected, idempotencyKey: 'approve-routine-bills' });
    assert.equal(await balance(), '100.00');
    assert.equal((await checked('expense.bill.batch.list', {}) as { records: unknown[] }).records.length, 0);
  });
});

test('each company has its own ledger, inbox and credentials', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'books-company-isolation-'));
  const engines: AccountingEngine[] = [];
  const servers: Array<ReturnType<ReturnType<typeof createApplication>['listen']>> = [];
  try {
    for (const id of ['salt-company', 'cedar-company']) {
      const dir = path.join(root, id);
      await mkdir(dir);
      const authFile = path.join(dir, 'auth.json');
      const tokenHash = createHash('sha256').update('fixture-secret-' + id).digest('hex');
      await writeFile(authFile, JSON.stringify({ principals: [{ ...owner, companyId: id, tokenHash }] }), { mode: 0o600 });
      const engine = await createEngine(path.join(dir, 'books.sqlite'), { companyId: id });
      engines.push(engine);
      await setUp(engine, { ...owner, companyId: id });
      const actor = { ...owner, companyId: id };
      const otherCompany = id === 'salt-company' ? 'cedar-company' : 'salt-company';
      await assert.rejects(engine.call({ ...actor, companyId: otherCompany }, 'document.list', { schema: 'Party' }), /Company access denied/);
      const probe = createServer();
      await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
      const address = probe.address();
      if (!address || typeof address === 'string') throw new Error('No test server address');
      const port = address.port;
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      const origin = 'http://127.0.0.1:' + port;
      const app = createApplication({ engine, authFile, companyId: id, webDir: path.resolve('web'), origin });
      const server = app.listen(port, '127.0.0.1');
      servers.push(server);
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const url = origin + '/api/v1/contract';
      for (const [key, expected] of [[id, 200], [otherCompany, 401]] as const) {
        const response = await fetch(url, {
          headers: { authorization: 'Bearer fixture-secret-' + key },
        });
        assert.equal(response.status, expected);
        if (expected === 200) {
          const contract = await response.json();
          assert.equal(contract.components.securitySchemes.AccessKey.scheme, 'bearer');
          assert.equal(contract.paths['/api/v1/operations/bank.bill.apply'].post.responses['200']
            .content['application/json'].schema.properties.result.properties.documentName.type, 'string');
        }
      }
    }
    await engines[0].close();
    engines.shift();
    const wrong = path.join(root, 'another-company');
    await mkdir(wrong);
    await copyFile(path.join(root, 'salt-company', 'books.sqlite'), path.join(wrong, 'books.sqlite'));
    await assert.rejects(
      createEngine(path.join(wrong, 'books.sqlite'), { companyId: 'another-company' }),
      /ledger belongs to another Books company/,
    );
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    await Promise.all(engines.map((engine) => engine.close()));
    await rm(root, { recursive: true, force: true });
  }
});

test('distinct forwards with a reused Message-ID retain both originals and require review', async () => {
  const original = mail(11, 'unpaid', 'F-A');
  const reused = mail(11, 'unpaid', 'F-B', '150.00');
  const messages = [original, reused, original, reused];
  await withBook({
    mailbox: {
      configured: true,
      async fetchUnseen() { return messages.splice(0).map((raw, index) => ({ id: String(index + 1), raw })); },
    },
  }, async (engine) => {
    const poll = await engine.call(owner, 'mail.poll', {
      idempotencyKey: 'reused-sender-message-id',
    }) as Receipt<{ stored: number; skipped: number }>;
    assert.equal(poll.result.stored, 2, 'two distinct documents arrived');
    assert.equal(poll.result.skipped, 2, 'the identical repeats were deduplicated');
    const drafts = (await engine.call(owner, 'expense.draft.list', {})) as {
      records: Array<Draft & { messageId: string; intakeNote?: string }>;
    };
    assert.equal(drafts.records.length, 2);
    const first = drafts.records.find((draft) => draft.invoiceNumber === 'F-A')!;
    const second = drafts.records.find((draft) => draft.invoiceNumber === 'F-B')!;
    assert.equal(first.messageId, '<fixture-11@example.com>');
    assert.equal(first.status, 'extracted');
    assert.equal(second.status, 'needs_fix');
    assert.match(second.intakeNote || '', /reused an email Message-ID/);
    const file = await engine.call(owner, 'mail.intake.original', {
      messageId: second.messageId,
    }) as { contentBase64: string };
    assert.deepEqual(Buffer.from(file.contentBase64, 'base64'), reused);
  });
});
