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
const setup = {
  companyName: 'Test Company',
  fullname: 'Test Admin',
  email: 'owner@example.com',
  bankName: 'Test Bank',
  fiscalYearStart: '2026-01-01',
  fiscalYearEnd: '2026-12-31',
  idempotencyKey: 'u2-setup',
};

type Created = {
  result: { id: string; email: string; groups: string[]; role: string };
};

test('admin creates a user who can sign in; default is receipts only', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-u2-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const created = (await engine.call(admin, 'user.create', {
      username: 'alex',
      email: 'alex@example.com',
      displayName: 'Alex',
      password: 'submitter-password-1',
      idempotencyKey: 'u2-create-alex',
    })) as Created;
    assert.equal(created.result.id, 'alex');
    assert.deepEqual(created.result.groups, ['receipts']);
    assert.equal(created.result.role, 'submitter');

    const actor = await engine.verifyPassword('alex', 'submitter-password-1');
    assert.equal(actor.id, 'alex');
    assert.equal(actor.role, 'submitter');
    assert.deepEqual(actor.groups, ['receipts']);

    await assert.rejects(
      () => engine.call(actor, 'document.list', { schema: 'JournalEntry' }),
      (error: Error & { status?: number }) => error.status === 403,
    );
    await assert.rejects(
      () => engine.call(actor, 'report.list', {}),
      (error: Error & { status?: number }) => error.status === 403,
    );
    const me = (await engine.call(actor, 'me.get', {})) as {
      groups: string[];
      lastLogin: string;
    };
    assert.deepEqual(me.groups, ['receipts']);
    assert.ok(me.lastLogin);
    const minted = (await engine.call(admin, 'user.createToken', {
      id: 'alex',
      label: 'api-key',
      idempotencyKey: 'u2-alex-key',
    })) as { result: { token: string } };
    assert.ok(minted.result.token);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a user can belong to read and receipts; write is a separate grant', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-u2-g-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const created = (await engine.call(admin, 'user.create', {
      username: 'pat',
      email: 'pat@example.com',
      displayName: 'Pat',
      password: 'reader-password-1',
      groups: ['read', 'receipts'],
      idempotencyKey: 'u2-create-pat',
    })) as Created;
    assert.equal(created.result.role, 'reader');
    assert.deepEqual(created.result.groups.sort(), ['read', 'receipts']);
    const pat: Actor = {
      id: 'pat',
      role: 'reader',
      kind: 'human',
      companyId: 'taikun',
      groups: ['read', 'receipts'],
    };
    const reports = await engine.call(pat, 'report.list', {});
    assert.ok(Array.isArray(reports) && reports.length);
    const journals = (await engine.call(pat, 'document.list', {
      schema: 'JournalEntry',
    })) as { total: number };
    assert.equal(journals.total, 0);
    await assert.rejects(
      () =>
        engine.call(pat, 'document.create', {
          schema: 'JournalEntry',
          data: { date: '2026-03-02' },
          idempotencyKey: 'u2-pat-write',
        }),
      (error: Error & { status?: number }) => error.status === 403,
    );

    await engine.call(admin, 'user.update', {
      id: 'pat',
      groups: ['write', 'receipts'],
      idempotencyKey: 'u2-pat-write-grant',
    });
    const writer: Actor = {
      id: 'pat',
      role: 'bookkeeper',
      kind: 'human',
      companyId: 'taikun',
      groups: ['write', 'receipts'],
    };
    const made = (await engine.call(writer, 'document.create', {
      schema: 'Party',
      data: { name: 'U2 Contact', role: 'Customer' },
      idempotencyKey: 'u2-pat-party',
    })) as { result?: { name: string }; name?: string };
    assert.ok(made.result?.name || made.name);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('public signup creates a receipts user who can sign in with email', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-u2-signup-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const actor = await engine.registerUser({
      email: 'sam@example.com',
      displayName: 'Sam',
      password: 'submitter-password-1',
    });
    assert.equal(actor.role, 'submitter');
    assert.deepEqual(actor.groups, ['receipts']);
    const signed = await engine.verifyPassword('sam@example.com', 'submitter-password-1');
    assert.equal(signed.id, actor.id);
    await assert.rejects(
      () =>
        engine.registerUser({
          email: 'sam@example.com',
          displayName: 'Sam Two',
          password: 'submitter-password-1',
        }),
      (error: Error & { status?: number }) => error.status === 409,
    );
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
