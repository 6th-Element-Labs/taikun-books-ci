import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../engine.cjs';
import { Actor, AccountingEngine, Action, Json } from '../contracts';
import { createApplication } from '../application';
import { ensureCredentials, addCredential } from '../auth';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Server } from 'node:http';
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
  idempotencyKey: 'test-setup',
};
type RecordView = {
  name: string;
  version: string;
  data: Record<string, Json>;
  status: string;
};
type WriteResult = { result: RecordView; receipt: { id: string; actor: string } };
const write = (value: Json) => value as unknown as WriteResult;
async function fixture(run: (engine: AccountingEngine, dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-test-'));
  const e = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await e.call(admin, 'company.configure', setup);
    await run(e, dir);
  } finally {
    await e.close();
    await rm(dir, { recursive: true, force: true });
  }
}
const journalData = {
  entryType: 'Journal Entry',
  date: '2026-09-01',
  accounts: [
    { account: 'Test Bank', debit: '100.00', credit: '0' },
    { account: 'Capital Stock', credit: '100.00', debit: '0' },
  ],
};

test('headless initialization, inherited accounting schema and four reports', () =>
  fixture(async (e) => {
    const status = (await e.call(reader, 'company.status', {})) as Record<string, Json>;
    assert.equal(status.name, 'Test Company');
    const schema = (await e.call(reader, 'schema.list', {})) as Array<{ name: string }>;
    assert.ok(schema.some((s) => s.name === 'JournalEntry'));
    const accounts = (await e.call(reader, 'document.list', {
      schema: 'Account',
      limit: 200,
    })) as { records: Array<{ name: string }> };
    const names = accounts.records.map((r) => r.name);
    for (const required of [
      'Accounts Receivable',
      'Accounts Payable',
      'Retained Earnings',
      'Capital Stock',
      'Owner Contributions',
      'Bank Accounts',
    ])
      assert.ok(names.includes(required), `missing account ${required}`);
    assert.ok(!names.includes('Debtors'));
    assert.ok(!names.includes('Creditors'));
    const customer = write(
      await e.call(bookkeeper, 'document.create', {
        schema: 'Party',
        data: { name: 'US Customer', role: 'Customer' },
        idempotencyKey: 'us-customer-account',
      }),
    );
    assert.equal(customer.result.data.defaultAccount, 'Accounts Receivable');
    const supplier = write(
      await e.call(bookkeeper, 'document.create', {
        schema: 'Party',
        data: { name: 'US Supplier', role: 'Supplier' },
        idempotencyKey: 'us-supplier-account',
      }),
    );
    assert.equal(supplier.result.data.defaultAccount, 'Accounts Payable');
    for (const report of [
      'GeneralLedger',
      'TrialBalance',
      'ProfitAndLoss',
      'BalanceSheet',
    ]) {
      const r = (await e.call(reader, 'report.run', { report })) as Record<
        string,
        Json
      >;
      assert.ok(Array.isArray(r.rows));
      assert.ok(Array.isArray(r.columns));
      const csv = (await e.call(reader, 'report.export', { report })) as Record<
        string,
        Json
      >;
      assert.equal(csv.filename, report + '.csv');
      assert.ok(String(csv.content).includes('\r\n'));
    }
    await assert.rejects(
      () =>
        e.call(admin, 'company.configure', { ...setup, idempotencyKey: 'setup-again' }),
      /already configured/,
    );
  }));
test('atomic retry receipts persist across restart and competing writers are rejected', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-restart-'));
  const file = path.join(dir, 'books.sqlite');
  let e = await createEngine(file);
  try {
    await e.call(admin, 'company.configure', setup);
    await assert.rejects(() => createEngine(file), /lock/i);
    const payload = {
      schema: 'Party',
      data: { name: 'Supplier One', role: 'Supplier' },
      idempotencyKey: 'supplier-retry',
    };
    const [a, b] = await Promise.all([
      e.call(bookkeeper, 'document.create', payload),
      e.call(bookkeeper, 'document.create', payload),
    ]);
    assert.deepEqual(a, b);
    assert.equal(write(a).result.data.createdBy, bookkeeper.id);
    await e.close();
    e = await createEngine(file);
    assert.deepEqual(await e.call(bookkeeper, 'document.create', payload), a);
    await assert.rejects(
      () =>
        e.call(bookkeeper, 'document.create', {
          ...payload,
          data: { name: 'Supplier Two' },
        }),
      /different operation/,
    );
  } finally {
    await e.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test('posting uses upstream ledger logic; stale versions and posted edits fail', () =>
  fixture(async (e) => {
    const created = write(
      await e.call(bookkeeper, 'document.create', {
        schema: 'JournalEntry',
        data: journalData,
        idempotencyKey: 'journal-create',
      }),
    );
    const posted = write(
      await e.call(bookkeeper, 'document.submit', {
        schema: 'JournalEntry',
        name: created.result.name,
        expectedVersion: created.result.version,
        idempotencyKey: 'journal-submit',
      }),
    );
    assert.equal(posted.result.status, 'Posted');
    const ledger = (await e.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
    })) as unknown as { records: RecordView[] };
    assert.equal(ledger.records.length, 2);
    const amounts = ledger.records.map((r) => r.data);
    assert.equal(
      amounts.reduce((sum, r) => sum + Number(r.debit) - Number(r.credit), 0),
      0,
    );
    assert.ok(amounts.every((r) => r.createdBy === bookkeeper.id));
    await assert.rejects(
      () =>
        e.call(bookkeeper, 'document.update', {
          schema: 'JournalEntry',
          name: created.result.name,
          expectedVersion: created.result.version,
          data: { userRemark: 'old' },
          idempotencyKey: 'stale-update',
        }),
      /changed/,
    );
    await assert.rejects(
      () =>
        e.call(bookkeeper, 'document.update', {
          schema: 'JournalEntry',
          name: created.result.name,
          expectedVersion: posted.result.version,
          data: { userRemark: 'edit' },
          idempotencyKey: 'posted-edit',
        }),
      /cannot be edited/,
    );
    const cancelled = write(
      await e.call(admin, 'document.cancel', {
        schema: 'JournalEntry',
        name: posted.result.name,
        expectedVersion: posted.result.version,
        reason: 'Duplicate journal',
        idempotencyKey: 'journal-cancel',
      }),
    );
    assert.equal(cancelled.result.status, 'Cancelled');
  }));
test('failed accounting validation rolls back the record, number series and receipt', () =>
  fixture(async (e) => {
    await assert.rejects(() =>
      e.call(bookkeeper, 'document.create', {
        schema: 'JournalEntry',
        data: {
          ...journalData,
          accounts: [
            { account: 'Test Bank', debit: '100', credit: '0' },
            { account: 'Capital Stock', credit: '99', debit: '0' },
          ],
        },
        idempotencyKey: 'unbalanced-journal',
      }),
    );
    const result = (await e.call(reader, 'document.list', {
      schema: 'JournalEntry',
    })) as Record<string, Json>;
    assert.equal(result.total, 0);
    const good = write(
      await e.call(bookkeeper, 'document.create', {
        schema: 'JournalEntry',
        data: journalData,
        idempotencyKey: 'balanced-journal',
      }),
    );
    assert.equal(good.result.name, 'JV-1001');
    const audit = (await e.call(reader, 'audit.list', {})) as Array<{ action: string }>;
    assert.equal(audit.length, 2);
  }));
test('a failure after ledger posting rolls back all related rows and the success receipt', () =>
  fixture(async (e) => {
    const module = require(path.resolve('dist/engine.cjs')) as {
      models: {
        JournalEntry: { prototype: { afterSubmit(this: unknown): Promise<void> } };
      };
    };
    const prototype = module.models.JournalEntry.prototype;
    const original = prototype.afterSubmit;
    const created = write(
      await e.call(admin, 'document.create', {
        schema: 'JournalEntry',
        data: journalData,
        idempotencyKey: 'rollback-create',
      }),
    );
    prototype.afterSubmit = async function () {
      await original.call(this);
      throw new Error('Injected failure after ledger write');
    };
    try {
      await assert.rejects(
        () =>
          e.call(admin, 'document.submit', {
            schema: 'JournalEntry',
            name: created.result.name,
            expectedVersion: created.result.version,
            idempotencyKey: 'rollback-submit',
          }),
        /Injected failure/,
      );
    } finally {
      prototype.afterSubmit = original;
    }
    const draft = (await e.call(reader, 'document.get', {
      schema: 'JournalEntry',
      name: created.result.name,
    })) as unknown as RecordView;
    assert.equal(draft.status, 'Draft');
    assert.equal(draft.version, created.result.version);
    const ledger = (await e.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
    })) as Record<string, Json>;
    assert.equal(ledger.total, 0);
    const audit = (await e.call(reader, 'audit.list', {})) as Json[];
    assert.equal(audit.length, 2);
    const retry = write(
      await e.call(admin, 'document.submit', {
        schema: 'JournalEntry',
        name: created.result.name,
        expectedVersion: created.result.version,
        idempotencyKey: 'rollback-submit',
      }),
    );
    assert.equal(retry.result.status, 'Posted');
  }));
test('authorization, actor metadata, child fields, and raw ledger writes are enforced', () =>
  fixture(async (e) => {
    await assert.rejects(
      () =>
        e.call(reader, 'document.create', {
          schema: 'Party',
          data: { name: 'Denied' },
          idempotencyKey: 'reader-write',
        }),
      /role/,
    );
    await assert.rejects(
      () =>
        e.call(bookkeeper, 'period.close', {
          through: '2026-01-01',
          reason: 'Unauthorized',
          idempotencyKey: 'agent-period',
        }),
      /role/,
    );
    await assert.rejects(
      () => e.call({ ...admin, companyId: 'other' as 'taikun' }, 'company.status', {}),
      /Company access/,
    );
    for (const data of [
      { name: 'Forged', createdBy: 'someone' },
      { name: 'Forged', unknownField: true },
    ])
      await assert.rejects(
        () =>
          e.call(admin, 'document.create', {
            schema: 'Party',
            data,
            idempotencyKey: 'bad-fields',
          }),
        /cannot be supplied/,
      );
    await assert.rejects(
      () =>
        e.call(admin, 'document.create', {
          schema: 'JournalEntry',
          data: {
            ...journalData,
            accounts: [{ account: 'Test Bank', createdBy: 'forged' }],
          },
          idempotencyKey: 'bad-child',
        }),
      /cannot be supplied/,
    );
    await assert.rejects(
      () =>
        e.call(admin, 'document.create', {
          schema: 'AccountingLedgerEntry',
          data: {},
          idempotencyKey: 'raw-ledger',
        }),
      /not exposed/,
    );
  }));
test('closed dates reject backdated creation, updates, and reversal; drafts block close', () =>
  fixture(async (e) => {
    const journal = write(
      await e.call(admin, 'document.create', {
        schema: 'JournalEntry',
        data: journalData,
        idempotencyKey: 'lock-journal',
      }),
    );
    await assert.rejects(
      () =>
        e.call(admin, 'period.close', {
          through: '2026-09-30',
          reason: 'Close test',
          idempotencyKey: 'close-drafts',
        }),
      /Resolve draft/,
    );
    const posted = write(
      await e.call(admin, 'document.submit', {
        schema: 'JournalEntry',
        name: journal.result.name,
        expectedVersion: journal.result.version,
        idempotencyKey: 'lock-submit',
      }),
    );
    await e.call(admin, 'period.close', {
      through: '2026-09-30',
      reason: 'Close test',
      bankException: 'Synthetic ledger without a statement fixture',
      idempotencyKey: 'close-period',
    });
    await assert.rejects(
      () =>
        e.call(admin, 'document.cancel', {
          schema: 'JournalEntry',
          name: posted.result.name,
          expectedVersion: posted.result.version,
          reason: 'Closed period reversal',
          idempotencyKey: 'locked-cancel',
        }),
      /closed through/,
    );
    await assert.rejects(
      () =>
        e.call(admin, 'document.create', {
          schema: 'JournalEntry',
          data: journalData,
          idempotencyKey: 'locked-create',
        }),
      /closed through/,
    );
  }));
test('concurrent optimistic writes have one winner and no lost updates', () =>
  fixture(async (e) => {
    const created = write(
      await e.call(admin, 'document.create', {
        schema: 'Party',
        data: { name: 'Concurrent' },
        idempotencyKey: 'concurrent-create',
      }),
    );
    const updates = await Promise.allSettled(
      ['+12025550101', '+12025550102'].map((value, index) =>
        e.call(bookkeeper, 'document.update', {
          schema: 'Party',
          name: created.result.name,
          expectedVersion: created.result.version,
          data: { phone: value },
          idempotencyKey: 'concurrent-' + index,
        }),
      ),
    );
    assert.equal(updates.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(updates.filter((r) => r.status === 'rejected').length, 1);
  }));
test('HTTP and real MCP client share records, auth, schemas and idempotency receipts', () =>
  fixture(async (e, dir) => {
    const ownerPath = await ensureCredentials(dir);
    assert.ok(ownerPath);
    const token = (await readFile(ownerPath, 'utf8')).trim();
    const readerPath = await addCredential(dir, 'http:reader', 'reader', 'human');
    const readerToken = (await readFile(readerPath, 'utf8')).trim();
    const listener: Server = await new Promise((resolve) => {
      const s = createApplication({
        engine: e,
        authFile: path.join(dir, 'auth.json'),
        webDir: path.resolve('web'),
        origin: 'http://127.0.0.1:18149',
      }).listen(18149, '127.0.0.1', () => resolve(s));
    });
    const base = 'http://127.0.0.1:18149';
    const client = new Client({ name: 'foundation-test', version: '1.0.0' });
    try {
      assert.equal(
        (
          await fetch(base + '/api/v1/operations/company.status', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await fetch(base + '/api/v1/operations/company.status', {
            method: 'POST',
            headers: {
              Authorization: 'Bearer invalid',
              'Content-Type': 'application/json',
            },
            body: '{}',
          })
        ).status,
        401,
      );
      const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      });
      await client.connect(transport);
      const tools = await client.listTools();
      assert.ok(
        tools.tools.some(
          (t) => t.name === 'books_document_create' && t.inputSchema.properties?.schema,
        ),
      );
      const payload = {
        schema: 'Party',
        data: { name: 'Transport Contact', role: 'Customer' },
        idempotencyKey: 'transport-retry',
      };
      const response = await fetch(base + '/api/v1/operations/document.create', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, 200);
      const httpResult = await response.json();
      const mcpResult = await client.callTool({
        name: 'books_document_create',
        arguments: payload,
      });
      const text = (mcpResult.content as Array<{ text: string }>)[0].text;
      assert.deepEqual(JSON.parse(text), httpResult);
      const read = await client.callTool({
        name: 'books_document_get',
        arguments: { schema: 'Party', name: 'Transport Contact' },
      });
      assert.equal(
        JSON.parse((read.content as Array<{ text: string }>)[0].text).name,
        'Transport Contact',
      );
      const forbidden = await fetch(base + '/api/v1/operations/document.create', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + readerToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ...payload, idempotencyKey: 'reader-transport' }),
      });
      assert.equal(forbidden.status, 403);
      const evil = await fetch(base + '/api/v1/operations/company.status', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(evil.status, 403);
      const login = await fetch(base + '/api/v1/session', {
        method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie')!;
      assert.ok(cookie.includes('HttpOnly'));
      const browser = await fetch(base + '/api/v1/operations/company.status', {
        method: 'POST',
        headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(browser.status, 200);
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }));
