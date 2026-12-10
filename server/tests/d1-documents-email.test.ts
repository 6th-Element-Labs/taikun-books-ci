/// <reference path="./better-sqlite3.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'os';
import path from 'node:path';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createEngine } from '../engine.cjs';
import { extractReceipt } from '../engine/extract-receipt';
import { operationResultSchema } from '../operation-results';
import { Actor, evidenceRelayId } from '../contracts';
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
  idempotencyKey: 'd1-setup',
};
type WriteResult = { result: { name?: string; version?: string; id?: string } };
const write = (value: unknown) => value as WriteResult;

function rfc822(opts: {
  from: string;
  to: string;
  subject: string;
  messageId: string;
  deliveredTo?: string;
  body: string;
  filename?: string;
  fileBytes?: Buffer;
}) {
  const delivered = opts.deliveredTo ? [`Delivered-To: ${opts.deliveredTo}`] : [];
  if (!opts.filename) {
    return Buffer.from(
      [
        `From: ${opts.from}`,
        `To: ${opts.to}`,
        `Subject: ${opts.subject}`,
        `Message-ID: ${opts.messageId}`,
        ...delivered,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        opts.body,
      ].join('\r\n'),
    );
  }
  const file = (opts.fileBytes || Buffer.from('PDF')).toString('base64');
  return Buffer.from(
    [
      `From: ${opts.from}`,
      `To: ${opts.to}`,
      `Subject: ${opts.subject}`,
      `Message-ID: ${opts.messageId}`,
      ...delivered,
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary=b',
      '',
      '--b',
      'Content-Type: text/plain; charset=utf-8',
      '',
      opts.body,
      '--b',
      'Content-Type: application/pdf',
      `Content-Disposition: attachment; filename="${opts.filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      file,
      '--b--',
      '',
    ].join('\r\n'),
  );
}

function memoryMailbox() {
  const messages: Array<{ id: string; raw: Buffer; seen: boolean }> = [];
  return {
    configured: true,
    messages,
    async fetchUnseen() {
      const unseen = messages.filter((row) => !row.seen);
      for (const row of unseen) row.seen = true;
      return unseen.map((row) => ({ id: row.id, raw: row.raw }));
    },
    async restoreUnseen(id: string) {
      const row = messages.find((item) => item.id === id);
      if (row) row.seen = false;
    },
  };
}

async function open(
  dir: string,
  mailbox?: ReturnType<typeof memoryMailbox> | { configured: boolean },
) {
  return createEngine(path.join(dir, 'books.sqlite'), {
    mailbox: mailbox as never,
  });
}

test('mail.poll is disabled without a mailbox and does not write rows', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-d1-off-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const poll = (
      await engine.call(admin, 'mail.poll', {
        idempotencyKey: 'd1-poll-off',
      })
    ) as { result: { disabled: boolean; polled: number } };
    assert.equal(poll.result.disabled, true);
    assert.equal(poll.result.polled, 0);
    const listed = (await engine.call(reader, 'mail.list', {})) as { total: number };
    assert.equal(listed.total, 0);
    const status = (await engine.call(reader, 'connections.status', {})) as {
      paths: Array<{ id: string; status: string }>;
    };
    assert.equal(status.paths.find((p) => p.id === 'email')?.status, 'not_configured');
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('shared inbox evidence survives company setup and ordinary ingestion still waits', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-d1-relay-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    const payload = {
      filename: 'sample-invoice.txt',
      mimeType: 'text/plain',
      contentBase64: Buffer.from('Sample invoice').toString('base64'),
      messageId: 'shared-inbox:setup-test',
      subject: 'Sample invoice',
      idempotencyKey: 'd1-relay-setup',
    };
    await assert.rejects(engine.call(bookkeeper, 'evidence.ingest', payload), { code: 'setup_required' });
    const relay: Actor = { ...bookkeeper, id: evidenceRelayId, role: 'submitter' };
    const accepted = write(await engine.call(relay, 'evidence.ingest', payload));
    assert.ok(accepted.result.id);
    await engine.call(admin, 'company.configure', setup);
    const listed = await engine.call(reader, 'mail.list', {}) as { records: Array<{ messageId: string }> };
    assert.deepEqual(listed.records.map(({ messageId }) => messageId), [payload.messageId]);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('poll stores books@ mail and skips other atlas mail', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-d1-poll-'));
  const box = memoryMailbox();
  box.messages.push({
    id: '1',
    seen: false,
    raw: rfc822({
      from: 'vendor@example.com',
      to: 'books@taikunai.com',
      subject: 'Staples receipt',
      messageId: '<receipt-1@example.com>',
      deliveredTo: 'books@taikunai.com',
      body: 'Office supplies',
      filename: 'staples.pdf',
      fileBytes: Buffer.from('%PDF-1.4 receipt'),
    }),
  });
  box.messages.push({
    id: '2',
    seen: false,
    raw: rfc822({
      from: 'friend@example.com',
      to: 'atlas@taikunai.com',
      subject: 'Personal',
      messageId: '<personal@example.com>',
      body: 'not books',
    }),
  });
  const engine = await open(dir, box);
  try {
    await engine.call(admin, 'company.configure', setup);
    const company = (await engine.call(reader, 'company.status', {})) as {
      capabilities: { emailIntake: string };
    };
    assert.equal(company.capabilities.emailIntake, 'admitted');
    const poll = (
      await engine.call(admin, 'mail.poll', {
        idempotencyKey: 'd1-poll-1',
      })
    ) as {
      result: { disabled: boolean; polled: number; stored: number; skipped: number };
    };
    assert.equal(poll.result.disabled, false);
    assert.equal(poll.result.stored, 1);
    assert.equal(poll.result.skipped, 1);
    assert.equal(box.messages[1].seen, false);
    const mail = (await engine.call(reader, 'mail.list', {})) as {
      total: number;
      records: Array<{ messageId: string; subject: string }>;
    };
    assert.equal(mail.total, 1);
    assert.equal(mail.records[0].messageId, '<receipt-1@example.com>');
    const files = (await engine.call(reader, 'evidence.list', {
      messageId: '<receipt-1@example.com>',
    })) as { total: number; records: Array<{ filename: string; sha256: string }> };
    assert.equal(files.total, 1);
    assert.equal(files.records[0].filename, 'staples.pdf');
    const digest = createHash('sha256').update(Buffer.from('%PDF-1.4 receipt')).digest('hex');
    assert.equal(files.records[0].sha256, digest);
    const again = (
      await engine.call(admin, 'mail.poll', {
        idempotencyKey: 'd1-poll-2',
      })
    ) as { result: { stored: number } };
    assert.equal(again.result.stored, 0);
    const status = (await engine.call(reader, 'connections.status', {})) as {
      paths: Array<{ id: string; status: string }>;
    };
    assert.equal(status.paths.find((p) => p.id === 'email')?.status, 'admitted');
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('bookkeeper cannot poll; reader cannot ingest or attach', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-d1-role-'));
  const engine = await open(dir, memoryMailbox());
  try {
    await engine.call(admin, 'company.configure', setup);
    await assert.rejects(
      () => engine.call(bookkeeper, 'mail.poll', { idempotencyKey: 'd1-no-poll' }),
      /permit|forbidden/i,
    );
    await assert.rejects(
      () =>
        engine.call(reader, 'evidence.ingest', {
          filename: 'a.txt',
          mimeType: 'text/plain',
          contentBase64: Buffer.from('hi').toString('base64'),
          idempotencyKey: 'd1-no-ingest',
        }),
      /permit|forbidden/i,
    );
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ingest, attach, detach, and cancel keep the file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-d1-attach-'));
  const engine = await open(dir);
  try {
    await engine.call(admin, 'company.configure', setup);
    const ingested = write(
      await engine.call(bookkeeper, 'evidence.ingest', {
        filename: 'bill.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('%PDF-1.4 bill').toString('base64'),
        idempotencyKey: 'd1-ingest',
      }),
    );
    assert.ok(ingested.result.id);
    const created = write(
      await engine.call(bookkeeper, 'document.create', {
        schema: 'JournalEntry',
        data: {
          entryType: 'Journal Entry',
          date: '2026-03-02',
          accounts: [
            { account: 'Office Expenses', debit: '10.00', credit: '0' },
            { account: 'Test Bank', debit: '0', credit: '10.00' },
          ],
        },
        idempotencyKey: 'd1-journal',
      }),
    );
    await engine.call(bookkeeper, 'evidence.attach', {
      evidenceId: ingested.result.id,
      schema: 'JournalEntry',
      recordName: created.result.name,
      idempotencyKey: 'd1-attach',
    });
    const linked = (await engine.call(reader, 'evidence.list', {
      schema: 'JournalEntry',
      recordName: created.result.name,
    })) as { total: number };
    assert.equal(linked.total, 1);
    await engine.call(bookkeeper, 'evidence.detach', {
      evidenceId: ingested.result.id,
      schema: 'JournalEntry',
      recordName: created.result.name,
      idempotencyKey: 'd1-detach',
    });
    const after = (await engine.call(reader, 'evidence.list', {
      schema: 'JournalEntry',
      recordName: created.result.name,
    })) as { total: number };
    assert.equal(after.total, 0);
    const got = (await engine.call(reader, 'evidence.get', {
      id: ingested.result.id,
    })) as { filename: string; contentBase64: string };
    assert.equal(got.filename, 'bill.pdf');
    assert.equal(Buffer.from(got.contentBase64, 'base64').toString(), '%PDF-1.4 bill');
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'evidence.attach', {
          evidenceId: ingested.result.id,
          schema: 'JournalEntry',
          recordName: 'MISSING-JE',
          idempotencyKey: 'd1-missing',
        }),
      /not found|not_found/i,
    );
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('HTTP and MCP accept the same evidence ingest payload', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-d1-http-'));
  const engine = await open(dir);
  try {
    await engine.call(admin, 'company.configure', setup);
    await ensureCredentials(dir);
    const tokenPath = await addCredential(dir, 'd1:keeper', 'bookkeeper', 'agent');
    const token = (await readFile(tokenPath, 'utf8')).trim();
    const adminPath = await addCredential(dir, 'd1:admin', 'admin', 'human');
    const adminToken = (await readFile(adminPath, 'utf8')).trim();
    const probe = createServer();
    const port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => {
        resolve((probe.address() as AddressInfo).port);
      });
    });
    await new Promise<void>((resolve, reject) =>
      probe.close((error) => (error ? reject(error) : resolve())),
    );
    const origin = 'http://127.0.0.1:' + port;
    const server: Server = await new Promise((resolve) => {
      const s = createApplication({
        engine,
        authFile: path.join(dir, 'auth.json'),
        webDir: path.resolve('web'),
        origin,
      }).listen(port, '127.0.0.1', () => resolve(s));
    });
    try {
      const payload = {
        filename: 'note.txt',
        mimeType: 'text/plain',
        contentBase64: Buffer.from('hello books').toString('base64'),
        idempotencyKey: 'd1-http-ingest',
      };
      const http = await fetch(origin + '/api/v1/operations/evidence.ingest', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      assert.equal(http.status, 200);
      const forbidden = await fetch(origin + '/api/v1/operations/mail.poll', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ idempotencyKey: 'd1-http-poll' }),
      });
      assert.equal(forbidden.status, 403);
      const client = new Client({ name: 'd1-mcp', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
          requestInit: { headers: { Authorization: 'Bearer ' + adminToken } },
        }),
      );
      const tools = await client.listTools();
      assert.ok(tools.tools.some((tool) => tool.name === 'books_mail_poll'));
      assert.ok(tools.tools.some((tool) => tool.name === 'books_evidence_attach'));
      await client.close();
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('mail text keeps the plain part of multipart/alternative and strips html', async () => {
  const { parseRfc822 } = await import('../engine/rfc822');
  const alternative = Buffer.from(
    [
      'From: Vendor <vendor@example.com>',
      'To: books@taikunai.com',
      'Subject: alt',
      'Message-ID: <alt@example.com>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/alternative; boundary=alt',
      '',
      '--alt',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Amount: $12.34',
      '--alt',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<div dir="ltr">Amount: $12.34</div>',
      '--alt--',
      '',
    ].join('\r\n'),
  );
  assert.equal(parseRfc822(alternative).text, 'Amount: $12.34');
  const htmlOnly = Buffer.from(
    [
      'From: Vendor <vendor@example.com>',
      'To: books@taikunai.com',
      'Subject: html',
      'Message-ID: <html@example.com>',
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Invoice <b>TV-1001</b></p><p>Total &amp; tax: $12.34</p>',
    ].join('\r\n'),
  );
  assert.equal(parseRfc822(htmlOnly).text, 'Invoice TV-1001\nTotal & tax: $12.34');
});

test('receipt intake records priced attempts by workflow for administrators', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-model-usage-'));
  const realFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async (_url, options) => {
    requests += 1;
    assert.equal(new Headers(options?.headers).get('x-litellm-tags'), 'books,document-extraction');
    return Response.json({
      model: 'gpt-6-luna',
      usage: { total_tokens: 1240 },
      choices: [{ message: { content: JSON.stringify({
        vendor: 'Synthetic Supply', date: '2026-12-10', total: '19.00',
        currency: 'USD', paymentStatus: 'paid', howPaid: 'personal',
      }) } }],
    }, { headers: { 'x-litellm-response-cost': '0.000179' } });
  };
  const engine = await createEngine(path.join(dir, 'books.sqlite'), {
    extractDocument: (input, log, retry) => extractReceipt(input, log, retry, {
      base: 'http://127.0.0.1:4000/v1', key: 'fixture', model: 'books-receipt', gateway: 'litellm',
    }),
  });
  try {
    await engine.call(admin, 'company.configure', setup);
    const baseline = await engine.call(admin, 'document.list', { schema: 'JournalEntry' });
    await assert.rejects(engine.call(reader, 'model.usage', {}), { code: 'forbidden' });
    await engine.call(bookkeeper, 'evidence.ingest', {
      filename: 'receipt.txt',
      mimeType: 'text/plain',
      contentBase64: Buffer.from('Synthetic receipt').toString('base64'),
      messageId: 'model-usage-fixture',
      fromAddr: 'test@example.com',
      idempotencyKey: 'model-usage-fixture',
    });
    const schema = operationResultSchema('model.usage');
    let result: any;
    for (let i = 0; i < 50; i++) {
      result = schema.parse(await engine.call(admin, 'model.usage', {}));
      if (result.recent.length) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(requests, 1);
    assert.equal(result.totals.calls, 1);
    assert.equal(result.workflows[0].workflow, 'receipt-extraction');
    assert.equal(result.workflows[0].costUsd, 0.000179);
    assert.equal(result.workflows[0].tokens, 1240);
    assert.equal(result.recent[0].model, 'gpt-6-luna');
    assert.ok(result.recent[0].runId);
    assert.equal(result.recent[0].outcome, 'extracted');
    assert.equal(result.recent[0].messageId, undefined);
    assert.deepEqual(await engine.call(admin, 'document.list', { schema: 'JournalEntry' }), baseline);
  } finally {
    globalThis.fetch = realFetch;
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
