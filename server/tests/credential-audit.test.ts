/// <reference path="./better-sqlite3.d.ts" />
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createEngine } from '../engine.cjs';
import type { Actor } from '../contracts';
import { visibleActions } from '../capabilities';

const owner: Actor = { id: 'owner', kind: 'human', role: 'admin', companyId: 'taikun' };

test('agent tools exclude personal credential administration', () => {
  const reader = visibleActions({ ...owner, kind: 'agent', role: 'reader' });
  assert.ok(reader.includes('company.status'));
  assert.ok(reader.includes('report.run'));
  assert.ok(!reader.includes('document.submit'));
  for (const action of ['me.changePassword', 'me.tokens.create', 'me.tokens.revoke'] as const) {
    assert.ok(visibleActions(owner).includes(action));
    assert.ok(!visibleActions({ ...owner, kind: 'agent' }).includes(action));
    assert.ok(!reader.includes(action));
  }
});

test('credential writes retain safe audit metadata and disclose issued secrets only once', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-secret-test-'));
  const file = path.join(dir, 'taikun.sqlite');
  const engine = await createEngine(file);
  try {
    await engine.call(owner, 'user.create', {
      username: 'fixture-person',
      email: 'fixture@example.com',
      password: 'fixture-initial-password',
      idempotencyKey: 'fixture-create-person',
    });
    await engine.call(owner, 'user.resetPassword', {
      id: 'fixture-person',
      password: 'fixture-reset-password',
      idempotencyKey: 'fixture-reset-person',
    });
    const user: Actor = { ...owner, id: 'fixture-person', role: 'submitter' };
    await engine.call(user, 'me.changePassword', {
      currentPassword: 'fixture-reset-password',
      newPassword: 'fixture-changed-password',
      idempotencyKey: 'fixture-change-person',
    });
    type Issue = {
      result: {
        id: string;
        token?: string;
        acceptUrl?: string;
        secretDisclosed?: boolean;
      };
      receipt: { id: string };
    };
    const operations = [
      ['user.createToken', owner, { id: 'fixture-person' }],
      ['me.tokens.create', user, { label: 'Fixture key' }],
      [
        'user.invite',
        owner,
        {
          username: 'fixture-invitee',
          email: 'invitee@example.com',
          role: 'reader',
        },
      ],
    ] as const;
    const issuedSecrets = [];
    for (const [action, actor, input] of operations) {
      const payload = { ...input, idempotencyKey: 'fixture-' + action };
      const first = (await engine.call(actor, action, payload)) as Issue;
      const replay = (await engine.call(actor, action, payload)) as Issue;
      assert.ok(first.result.token);
      issuedSecrets.push(first.result.token);
      assert.equal(replay.result.id, first.result.id);
      assert.equal(replay.receipt.id, first.receipt.id);
      assert.equal(replay.result.token, undefined);
      assert.equal(replay.result.acceptUrl, undefined);
      assert.equal(replay.result.secretDisclosed, false);
    }

    const db = new Database(file);
    try {
      const audit = db.prepare('SELECT action, request, result FROM TBAudit').all();
      const receipts = db.prepare('SELECT response FROM TBReceipt').all();
      const persisted = JSON.stringify({ audit, receipts });
      assert.equal(audit.length, 6);
      assert.equal(receipts.length, 6);
      for (const secret of [
        'fixture-initial-password',
        'fixture-reset-password',
        'fixture-changed-password',
        ...issuedSecrets,
      ])
        assert.equal(persisted.includes(secret), false);
    } finally {
      db.close();
    }
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('credential migration preserves old audit and receipt identities and removes historical disclosures', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-secret-migration-'));
  const file = path.join(dir, 'taikun.sqlite');
  try {
    const original = await createEngine(file);
    const invitation = {
      username: 'legacy-invitee',
      email: 'legacy@example.com',
      role: 'reader',
      idempotencyKey: 'legacy-invite-request',
    };
    try {
      await original.call(owner, 'user.create', {
        username: 'legacy-fixture',
        email: 'legacy-fixture@example.com',
        password: 'legacy-only-password',
        idempotencyKey: 'legacy-create-request',
      });
      await original.call(owner, 'user.invite', invitation);
    } finally {
      await original.close();
    }

    const legacy = new Database(file);
    let before: unknown[];
    let replayBefore: unknown[];
    try {
      legacy.prepare('DELETE FROM TBMigration WHERE version >= 15').run();
      legacy
        .prepare(
          "UPDATE TBAudit SET request=json_set(request,'$.password',?) WHERE action='user.create'",
        )
        .run('old-synthetic-password');
      legacy
        .prepare(
          "UPDATE TBAudit SET result=json_set(result,'$.token',?,'$.acceptUrl',?) WHERE action='user.invite'",
        )
        .run('old-synthetic-invite', '/#accept/old-synthetic-invite');
      legacy
        .prepare(
          `UPDATE TBReceipt SET response=json_set(response,'$.result.token',?,'$.result.acceptUrl',?)
        WHERE json_extract(response,'$.receipt.action')='user.invite'`,
        )
        .run('old-synthetic-invite', '/#accept/old-synthetic-invite');
      before = legacy
        .prepare('SELECT id, actor, action, created FROM TBAudit ORDER BY sequence')
        .all();
      replayBefore = legacy
        .prepare('SELECT key, actor, requestHash, created FROM TBReceipt ORDER BY key')
        .all();
    } finally {
      legacy.close();
    }

    const upgraded = await createEngine(file);
    try {
      const replay = await upgraded.call(owner, 'user.invite', invitation);
      assert.equal(JSON.stringify(replay).includes('old-synthetic-invite'), false);
      assert.equal(JSON.stringify(replay).includes('legacy-invitee'), true);
    } finally {
      await upgraded.close();
    }
    const db = new Database(file);
    try {
      assert.deepEqual(
        db
          .prepare('SELECT id, actor, action, created FROM TBAudit ORDER BY sequence')
          .all(),
        before,
      );
      assert.deepEqual(
        db
          .prepare(
            'SELECT key, actor, requestHash, created FROM TBReceipt ORDER BY key',
          )
          .all(),
        replayBefore,
      );
      const bodies = JSON.stringify([
        db.prepare('SELECT request, result FROM TBAudit').all(),
        db.prepare('SELECT response FROM TBReceipt').all(),
      ]);
      assert.equal(bodies.includes('old-synthetic-'), false);
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
