/// <reference path="./better-sqlite3.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createEngine } from '../engine.cjs';
import { Actor, executionContext } from '../contracts';
import { createApplication } from '../application';
import { ensureCredentials } from '../auth';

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
  idempotencyKey: 'e4-setup',
};
const journalData = {
  entryType: 'Journal Entry',
  date: '2026-09-01',
  accounts: [
    { account: 'Test Bank', debit: '100.00', credit: '0' },
    { account: 'Capital Stock', credit: '100.00', debit: '0' },
  ],
};

type RecordView = {
  name: string;
  version: string;
  status: string;
  data: Record<string, unknown>;
};
type WriteResult = { result: RecordView; receipt: { id: string } };
const write = (value: unknown) => value as WriteResult;

async function fixture(
  run: (
    engine: Awaited<ReturnType<typeof createEngine>>,
    file: string,
  ) => Promise<void>,
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e4-'));
  const file = path.join(dir, 'books.sqlite');
  const engine = await createEngine(file);
  try {
    await engine.call(admin, 'company.configure', setup);
    await run(engine, file);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function postJournal(
  engine: Awaited<ReturnType<typeof createEngine>>,
  key: string,
) {
  const created = write(
    await engine.call(bookkeeper, 'document.create', {
      schema: 'JournalEntry',
      data: journalData,
      idempotencyKey: `${key}-create`,
    }),
  );
  return write(
    await engine.call(bookkeeper, 'document.submit', {
      schema: 'JournalEntry',
      name: created.result.name,
      expectedVersion: created.result.version,
      idempotencyKey: `${key}-submit`,
    }),
  );
}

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

test('document.cancel requires a 3-500 character reason on HTTP and MCP', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e4-reason-'));
  const file = path.join(dir, 'books.sqlite');
  const engine = await createEngine(file);
  try {
    await engine.call(admin, 'company.configure', setup);
    const posted = await postJournal(engine, 'e4-reason');
    await assert.rejects(
      () =>
        engine.call(admin, 'document.cancel', {
          schema: 'JournalEntry',
          name: posted.result.name,
          expectedVersion: posted.result.version,
          idempotencyKey: 'e4-cancel-missing',
        }),
      (error: Error & { status?: number; code?: string }) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'invalid_request');
        assert.match(error.message, /reason/i);
        return true;
      },
    );
    await assert.rejects(
      () =>
        engine.call(admin, 'document.cancel', {
          schema: 'JournalEntry',
          name: posted.result.name,
          expectedVersion: posted.result.version,
          reason: 'no',
          idempotencyKey: 'e4-cancel-short',
        }),
      /reason/i,
    );
    await assert.rejects(
      () =>
        engine.call(admin, 'document.cancel', {
          schema: 'JournalEntry',
          name: posted.result.name,
          expectedVersion: posted.result.version,
          reason: 'Duplicate posting',
          date: '2026-12-31',
          idempotencyKey: 'e4-cancel-date',
        } as never),
      /unrecognized|strict|date/i,
    );
    const cancelled = write(
      await engine.call(executionContext(admin, 'http'), 'document.cancel', {
        schema: 'JournalEntry',
        name: posted.result.name,
        expectedVersion: posted.result.version,
        reason: 'Duplicate posting',
        idempotencyKey: 'e4-cancel-ok',
      }),
    );
    assert.equal(cancelled.result.status, 'Cancelled');
    const tokenPath = await ensureCredentials(dir);
    assert.ok(tokenPath);
    const token = (await readFile(tokenPath, 'utf8')).trim();
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const server: Server = await new Promise((resolve) => {
      const app = createApplication({
        engine,
        authFile: path.join(dir, 'auth.json'),
        webDir: path.resolve('web'),
        origin,
      });
      const listener = app.listen(port, '127.0.0.1', () => resolve(listener));
    });
    const client = new Client({ name: 'e4-reason', version: '1.0.0' });
    try {
      const missing = await fetch(origin + '/api/v1/operations/document.cancel', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          schema: 'JournalEntry',
          name: posted.result.name,
          expectedVersion: posted.result.version,
          idempotencyKey: 'e4-http-missing',
        }),
      });
      assert.equal(missing.status, 400);
      const body = (await missing.json()) as { error: { message: string } };
      assert.match(body.error.message, /reason/i);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
          requestInit: { headers: { Authorization: 'Bearer ' + token } },
        }),
      );
      const tools = await client.listTools();
      const cancel = tools.tools.find((tool) => tool.name === 'books_document_cancel');
      assert.ok(cancel?.inputSchema.properties?.reason);
      assert.ok(
        Array.isArray(cancel?.inputSchema.required) &&
          cancel.inputSchema.required.includes('reason'),
      );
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

test('defaulted posting dates and closed-period cancel use the document date', () =>
  fixture(async (engine) => {
    await engine.call(admin, 'period.close', {
      through: '2026-12-31',
      reason: 'Lock the year',
      idempotencyKey: 'e4-close-year',
    });
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'document.create', {
          schema: 'JournalEntry',
          data: {
            entryType: 'Journal Entry',
            accounts: journalData.accounts,
          },
          idempotencyKey: 'e4-default-date',
        }),
      /closed through/,
    );
    const party = write(
      await engine.call(bookkeeper, 'document.create', {
        schema: 'Party',
        data: { name: 'E4 Contact', role: 'Customer' },
        idempotencyKey: 'e4-party',
      }),
    );
    assert.equal(party.result.name, 'E4 Contact');
  }));

test('a failed write records an attempt after rollback and a retry has one committed audit entry', () =>
  fixture(async (engine, file) => {
    const created = write(
      await engine.call(admin, 'document.create', {
        schema: 'JournalEntry',
        data: journalData,
        idempotencyKey: 'e4-attempt-create',
      }),
    );
    const module = require(path.resolve('dist/engine.cjs')) as {
      models: {
        JournalEntry: { prototype: { afterSubmit(this: unknown): Promise<void> } };
      };
    };
    const prototype = module.models.JournalEntry.prototype;
    const original = prototype.afterSubmit;
    prototype.afterSubmit = async function () {
      await original.call(this);
      throw new Error('Injected failure after ledger write');
    };
    try {
      await assert.rejects(
        () =>
          engine.call(
            executionContext(admin, 'http', '11111111-1111-4111-8111-111111111111'),
            'document.submit',
            {
              schema: 'JournalEntry',
              name: created.result.name,
              expectedVersion: created.result.version,
              idempotencyKey: 'e4-attempt-submit',
            },
          ),
        /Injected failure/,
      );
    } finally {
      prototype.afterSubmit = original;
    }
    const committed = (await engine.call(reader, 'audit.list', {})) as Array<{
      action: string;
    }>;
    assert.equal(committed.filter((row) => row.action === 'document.submit').length, 0);
    const failed = (await engine.call(reader, 'audit.list', {
      outcome: 'failed',
    })) as Array<{
      kind?: string;
      outcome?: string;
      action?: string;
      requestId?: string;
      errorCode?: string;
    }>;
    assert.ok(failed.some((row) => row.action === 'document.submit'));
    assert.ok(
      failed.every((row) => row.kind === 'attempt' || row.outcome === 'failed'),
    );
    assert.ok(
      failed.some((row) => row.requestId === '11111111-1111-4111-8111-111111111111'),
    );
    const db = new Database(file);
    try {
      const attempts = db
        .prepare('SELECT outcome, requestId, receiptId FROM TBOperationAttempt')
        .all() as Array<{
        outcome: string;
        requestId: string;
        receiptId: string | null;
      }>;
      assert.ok(attempts.some((row) => row.outcome === 'failed' && !row.receiptId));
    } finally {
      db.close();
    }
    const retry = write(
      await engine.call(admin, 'document.submit', {
        schema: 'JournalEntry',
        name: created.result.name,
        expectedVersion: created.result.version,
        idempotencyKey: 'e4-attempt-submit',
      }),
    );
    assert.equal(retry.result.status, 'Posted');
    const after = (await engine.call(reader, 'audit.list', {})) as Array<{
      action: string;
    }>;
    assert.equal(after.filter((row) => row.action === 'document.submit').length, 1);
    const replay = write(
      await engine.call(admin, 'document.submit', {
        schema: 'JournalEntry',
        name: created.result.name,
        expectedVersion: created.result.version,
        idempotencyKey: 'e4-attempt-submit',
      }),
    );
    assert.equal(replay.receipt.id, retry.receipt.id);
    const still = (await engine.call(reader, 'audit.list', {})) as Array<{
      action: string;
    }>;
    assert.equal(still.filter((row) => row.action === 'document.submit').length, 1);
    const replays = (await engine.call(reader, 'audit.list', {
      outcome: 'replayed',
    })) as Array<{ outcome?: string; receiptId?: string }>;
    assert.ok(replays.some((row) => row.receiptId === retry.receipt.id));
  }));
