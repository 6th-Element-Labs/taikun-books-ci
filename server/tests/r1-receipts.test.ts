/// <reference path="./better-sqlite3.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'os';
import path from 'node:path';
import { createEngine } from '../engine.cjs';
import { Actor } from '../contracts';

const admin: Actor = {
  id: 'owner',
  role: 'admin',
  kind: 'human',
  companyId: 'taikun',
};
const agent: Actor = {
  id: 'owner',
  role: 'bookkeeper',
  kind: 'agent',
  companyId: 'taikun',
};
const setup = {
  companyName: 'Test Company',
  fullname: 'Test Admin',
  email: 'owner@example.com',
  bankName: 'Test Bank',
  fiscalYearStart: '2026-01-01',
  fiscalYearEnd: '2026-12-31',
  idempotencyKey: 'r1-setup',
};
type Engine = Awaited<ReturnType<typeof createEngine>>;
type AccountingEngineCall = (
  actor: Actor,
  action: string,
  payload: Record<string, unknown>,
) => Promise<unknown>;
const call = (engine: Engine, actor: Actor, action: string, payload: Record<string, unknown>) =>
  (engine.call as AccountingEngineCall)(actor, action, payload);

function rfc822(from: string, subject: string, messageId: string, body: string) {
  return Buffer.from(
    [
      `From: ${from}`,
      'To: books@taikunai.com',
      `Subject: ${subject}`,
      `Message-ID: ${messageId}`,
      'Delivered-To: books@taikunai.com',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      body,
    ].join('\r\n'),
  );
}

const cleanBody = [
  'Vendor: Staples',
  'Date: 2026-09-20',
  'Total: 42.50',
  'Currency: USD',
  'Paid with: personal',
  'Account: Office Expenses',
  'Summary: Paper',
].join('\n');

function mailbox() {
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

async function ready() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-r1-'));
  const box = mailbox();
  const engine = await createEngine(path.join(dir, 'books.sqlite'), { mailbox: box as never });
  await engine.call(admin, 'company.configure', setup);
  await engine.call(admin, 'user.create', {
    username: 'steve',
    email: 'steve@example.com',
    displayName: 'Steve',
    password: 'steve-password-1',
    groups: ['admin'],
    idempotencyKey: 'r1-user-steve',
  });
  await engine.call(admin, 'user.create', {
    username: 'sam',
    email: 'sam@example.com',
    displayName: 'Sam',
    password: 'sam-password-01',
    idempotencyKey: 'r1-user-sam',
  });
  await engine.call(admin, 'document.create', {
    schema: 'Account',
    data: {
      name: 'Fixture Owner Advance',
      rootType: 'Liability',
      parentAccount: 'Long-term Liabilities',
      isGroup: false,
    },
    idempotencyKey: 'r1-acct-loan',
  });
  await engine.call(admin, 'expense.funding.configure', {
    ownerAdvance: 'Fixture Owner Advance', cash: 'Test Bank', idempotencyKey: 'r1-expense-funding',
  });
  return { dir, box, engine };
}

test('a forwarded receipt becomes a draft on Receipts and does not post', async () => {
  const { dir, box, engine } = await ready();
  try {
    box.messages.push({
      id: '1',
      seen: false,
      raw: rfc822('Steve <steve@example.com>', 'Staples', '<r1@example.com>', cleanBody),
    });
    await call(engine, admin, 'mail.poll', { idempotencyKey: 'r1-poll-1' });
    const sam: Actor = {
      id: 'sam',
      role: 'submitter',
      kind: 'human',
      companyId: 'taikun',
      groups: ['receipts'],
    };
    const own = (await call(engine, sam, 'expense.draft.list', {})) as {
      total: number;
    };
    assert.equal(own.total, 0);
    const listed = (await call(engine, admin, 'expense.draft.list', {})) as {
      total: number;
      records: Array<{ vendor: string; total: string; status: string; ownerUserId: string }>;
    };
    assert.equal(listed.total, 1);
    assert.equal(listed.records[0].ownerUserId, 'steve');
    assert.equal(listed.records[0].vendor, 'Staples');
    assert.equal(listed.records[0].total, '42.50');
    assert.equal(listed.records[0].status, 'extracted');
    const journals = (await engine.call(admin, 'document.list', {
      schema: 'JournalEntry',
    })) as { total: number };
    assert.equal(journals.total, 0);
    await assert.rejects(
      () => call(engine, sam, 'expense.draft.accept', { id: 'missing', idempotencyKey: 'r1-sam-accept' }),
      (error: Error & { status?: number }) => error.status === 403,
    );
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a reviewer corrects an incomplete receipt before approval; an agent accepts a clean draft', async () => {
  const { dir, box, engine } = await ready();
  try {
    box.messages.push({
      id: '1',
      seen: false,
      raw: rfc822(
        'Steve <steve@example.com>',
        'Note',
        '<vague@example.com>',
        'Date: 2026-09-21\nTotal: 10.00\n',
      ),
    });
    box.messages.push({
      id: '2',
      seen: false,
      raw: rfc822('Steve <steve@example.com>', 'Staples', '<clean@example.com>', cleanBody),
    });
    await call(engine, admin, 'mail.poll', { idempotencyKey: 'r1-poll-2' });
    const listed = (await call(engine, admin, 'expense.draft.list', {})) as {
      records: Array<{ id: string; status: string; vendor: string }>;
    };
    const vague = listed.records.find((row) => row.status === 'needs_fix');
    const clean = listed.records.find((row) => row.vendor === 'Staples');
    assert.ok(vague);
    assert.ok(clean);
    await assert.rejects(
      () =>
        call(engine, agent, 'expense.draft.accept', {
          id: vague.id,
          idempotencyKey: 'r1-agent-vague',
        }),
      (error: Error & { status?: number }) => error.status === 409,
    );
    const posted = (await call(engine, agent, 'expense.draft.accept', {
      id: clean.id,
      idempotencyKey: 'r1-agent-clean',
    })) as { result: { status: string; postedName: string } };
    assert.equal(posted.result.status, 'posted');
    assert.ok(posted.result.postedName);
    const journals = (await engine.call(admin, 'document.list', {
      schema: 'JournalEntry',
    })) as { total: number; records: Array<{ name: string; status: string }> };
    assert.equal(journals.total, 1);
    assert.equal(journals.records[0].status, 'Posted');
    await call(engine, admin, 'expense.draft.update', {
      id: vague.id, vendor: 'Fixture supplier', currency: 'USD', funding: 'cash',
      suggestedAccount: 'Office Expenses', idempotencyKey: 'r1-vague-edit',
    });
    const preview = (await call(engine, admin, 'expense.draft.preview', { id: vague.id })) as {
      expectedUpdated: string; journal: { accounts: Array<{ account: string }> };
    };
    assert.equal(preview.journal.accounts[1].account, 'Test Bank');
    const human = (await call(engine, admin, 'expense.draft.accept', {
      id: vague.id,
      expectedUpdated: preview.expectedUpdated,
      idempotencyKey: 'r1-human-vague',
    })) as { result: { status: string } };
    assert.equal(human.result.status, 'posted');
    const after = (await engine.call(admin, 'document.list', {
      schema: 'JournalEntry',
    })) as { total: number };
    assert.equal(after.total, 2);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an agent does not Accept a duplicate; a human can', async () => {
  const { dir, box, engine } = await ready();
  try {
    box.messages.push({
      id: '1',
      seen: false,
      raw: rfc822('Steve <steve@example.com>', 'Staples 1', '<one@example.com>', cleanBody),
    });
    box.messages.push({
      id: '2',
      seen: false,
      raw: rfc822('Steve <steve@example.com>', 'Staples 2', '<two@example.com>', cleanBody),
    });
    await call(engine, admin, 'mail.poll', { idempotencyKey: 'r1-poll-3' });
    const listed = (await call(engine, admin, 'expense.draft.list', {})) as {
      records: Array<{ id: string; status: string; duplicateOf: string }>;
    };
    const duplicate = listed.records.find((row) => row.status === 'duplicate');
    assert.ok(duplicate);
    await assert.rejects(
      () =>
        call(engine, agent, 'expense.draft.accept', {
          id: duplicate.id,
          idempotencyKey: 'r1-agent-dup',
        }),
      (error: Error & { status?: number }) => error.status === 409,
    );
    const human = (await call(engine, admin, 'expense.draft.accept', {
      id: duplicate.id,
      duplicateReason: 'Reviewer compared these separate purchases',
      idempotencyKey: 'r1-human-dup',
    })) as { result: { status: string } };
    assert.equal(human.result.status, 'posted');
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a fresh company can preview and post to each configured receipt funding account', async () => {
  const { dir, box, engine } = await ready();
  try {
    const variants = [
      { kind: 'cash', account: 'Test Bank' },
      { kind: 'card', account: 'Fixture Company Card' },
      { kind: 'ownerAdvance', account: 'Fixture Owner Advance' },
      { kind: 'employeePayable', account: 'Fixture Employee Payable' },
    ];
    for (const { kind, account } of variants.filter((item) => ['card', 'employeePayable'].includes(item.kind))) {
      await call(engine, admin, 'document.create', {
        schema: 'Account', data: { name: account, rootType: 'Liability', parentAccount: 'Current Liabilities', isGroup: false },
        idempotencyKey: 'r1-funding-account-' + kind,
      });
    }
    await assert.rejects(
      () => call(engine, admin, 'expense.funding.configure', { card: 'Office Expenses', idempotencyKey: 'r1-invalid-card' }),
      /eligible posting account/,
    );
    await call(engine, admin, 'expense.funding.configure', {
      card: 'Fixture Company Card', employeePayable: 'Fixture Employee Payable', idempotencyKey: 'r1-card-and-payable',
    });
    for (const { kind } of variants)
      box.messages.push({ id: kind, seen: false, raw: rfc822(
        'Steve <steve@example.com>', 'Vendor ' + kind, `<${kind}@example.com>`,
        cleanBody.replace('Staples', 'Vendor ' + kind).replace('Paid with: personal', 'Paid with: company'),
      ) });
    await call(engine, admin, 'mail.poll', { idempotencyKey: 'r1-poll-all-funding' });
    const { records } = (await call(engine, admin, 'expense.draft.list', {})) as {
      records: Array<{ id: string; vendor: string; howPaid: string; updated: string }>;
    };
    for (const { kind, account } of variants) {
      const row = records.find(({ vendor }) => vendor === 'Vendor ' + kind)!;
      assert.equal(row.howPaid, 'company');
      await call(engine, admin, 'expense.draft.update', {
        id: row.id, funding: kind, tax: '4.00', expectedUpdated: row.updated, idempotencyKey: 'r1-edit-' + kind,
      });
      const preview = (await call(engine, admin, 'expense.draft.preview', { id: row.id })) as {
        expectedUpdated: string; journal: { accounts: Array<{ account: string; credit: string }> };
      };
      assert.deepEqual(preview.journal.accounts[1], { account, debit: '0', credit: '42.50' });
      await assert.rejects(
        () => call(engine, admin, 'expense.draft.accept', {
          id: row.id, expectedUpdated: '2025-01-01T00:00:00.000Z', idempotencyKey: 'r1-stale-' + kind,
        }),
        /changed after review/,
      );
      const { result } = (await call(engine, admin, 'expense.draft.accept', {
        id: row.id, expectedUpdated: preview.expectedUpdated, idempotencyKey: 'r1-approve-' + kind,
      })) as { result: { status: string; funding: string; approval: { reviewer: string } } };
      assert.equal(result.status, 'posted');
      assert.equal(result.funding, kind);
      assert.equal(result.approval.reviewer, admin.id);
    }
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
