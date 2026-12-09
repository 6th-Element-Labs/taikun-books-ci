/// <reference path="./better-sqlite3.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createEngine } from '../engine.cjs';
import { Actor } from '../contracts';

const admin: Actor = {
  id: 'test:admin',
  role: 'admin',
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
  idempotencyKey: 'e3-setup',
};
const party = {
  schema: 'Party',
  data: { name: 'E3 Contact', role: 'Customer' },
  idempotencyKey: 'e3-party',
};

function openSqlite(file: string) {
  return new Database(file);
}

function tableNames(db: Database): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
      name: string;
    }>
  ).map((row) => row.name);
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return (
    '{' +
    Object.keys(value as object)
      .sort()
      .map(
        (k) =>
          JSON.stringify(k) + ':' + canonical((value as Record<string, unknown>)[k]),
      )
      .join(',') +
    '}'
  );
}

function requestHash(action: string, payload: unknown): string {
  return createHash('sha256').update(canonical({ action, payload })).digest('hex');
}

function ensureLedger(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS TBMigration (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied TEXT NOT NULL
    );
  `);
}

// Rebuild the deployed 4-column receipt table on a configured company file.
// Seeding TB* tables before the first Frappe migrate lets updateSchemas wipe them.
function installLegacyReceipt(
  file: string,
  row: { key: string; requestHash: string; response: string; created: string },
) {
  const db = openSqlite(file);
  db.exec(`
    DROP TABLE IF EXISTS TBMigration;
    DROP TABLE IF EXISTS TBReceipt;
    CREATE TABLE TBReceipt (
      key TEXT PRIMARY KEY,
      requestHash TEXT NOT NULL,
      response TEXT NOT NULL,
      created TEXT NOT NULL
    );
  `);
  db.prepare(
    'INSERT INTO TBReceipt (key, requestHash, response, created) VALUES (?, ?, ?, ?)',
  ).run(row.key, row.requestHash, row.response, row.created);
  db.close();
}

test('a new company file records the service migration ledger', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e3-new-'));
  const file = path.join(dir, 'books.sqlite');
  const engine = await createEngine(file);
  try {
    await engine.call(admin, 'company.configure', setup);
  } finally {
    await engine.close();
  }
  const db = openSqlite(file);
  try {
    assert.ok(tableNames(db).includes('TBMigration'));
    const versions = db
      .prepare('SELECT version, name, checksum FROM TBMigration ORDER BY version')
      .all() as Array<{ version: number; name: string; checksum: string }>;
    assert.ok(versions.some((row) => row.version === 1));
    assert.ok(versions.some((row) => row.version === 2));
    assert.ok(versions.every((row) => row.checksum.length >= 32));
    const columns = db.prepare('PRAGMA table_info(TBReceipt)').all() as Array<{
      name: string;
    }>;
    const names = columns.map((column) => column.name);
    assert.ok(names.includes('actor'));
    assert.ok(names.includes('idempotencyKey'));
    assert.ok(names.includes('keyVersion'));
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('legacy receipts upgrade and still replay; colon collisions stay isolated', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e3-upgrade-'));
  const file = path.join(dir, 'books.sqlite');
  const prepared = await createEngine(file);
  await prepared.call(admin, 'company.configure', setup);
  await prepared.close();
  const response = {
    result: { name: 'Legacy Contact' },
    receipt: { id: 'legacy-receipt', actor: 'test:admin', actorKind: 'human' },
  };
  const payload = {
    schema: 'Party',
    data: { name: 'Legacy Contact', role: 'Customer' },
    idempotencyKey: 'legacy-party',
  };
  installLegacyReceipt(file, {
    key: 'test:admin:legacy-party',
    requestHash: requestHash('document.create', payload),
    response: JSON.stringify(response),
    created: '2020-01-01T00:00:00.000Z',
  });
  const engine = await createEngine(file);
  try {
    await access(file + '.pre-migrate-2');
    assert.equal((await stat(file + '.pre-migrate-2')).mode & 0o777, 0o600);
    const replay = await engine.call(admin, 'document.create', payload);
    assert.deepEqual(replay, response);
    const colliding = (await engine.call({ ...admin, id: 'test' }, 'document.create', {
      schema: 'Party',
      data: { name: 'Other Contact', role: 'Customer' },
      idempotencyKey: 'admin:legacy-party',
    })) as { result: { name: string }; receipt: { id: string } };
    assert.notEqual(colliding.receipt.id, 'legacy-receipt');
    assert.equal(colliding.result.name, 'Other Contact');
  } finally {
    await engine.close();
  }
  const preserved = openSqlite(file);
  try {
    assert.ok(tableNames(preserved).includes('TBAudit'));
    assert.ok(tableNames(preserved).includes('TBPeriodLock'));
    const audit = preserved.prepare('SELECT COUNT(*) AS n FROM TBAudit').get() as {
      n: number;
    };
    assert.ok(audit.n >= 1);
  } finally {
    preserved.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an ambiguous receipt row stops migration and leaves the file recoverable', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e3-ambiguous-'));
  const file = path.join(dir, 'books.sqlite');
  const prepared = await createEngine(file);
  await prepared.call(admin, 'company.configure', setup);
  await prepared.close();
  installLegacyReceipt(file, {
    key: 'not-a-prefix',
    requestHash: 'abc',
    response: JSON.stringify({ receipt: { actor: 'test:admin' } }),
    created: '2020-01-01T00:00:00.000Z',
  });
  await assert.rejects(async () => {
    const engine = await createEngine(file);
    await engine.close();
    throw new Error('company file opened');
  }, /ambiguous receipt|malformed receipt/i);
  const db = openSqlite(file);
  try {
    const row = db.prepare('SELECT key FROM TBReceipt').get() as { key: string };
    assert.equal(row.key, 'not-a-prefix');
    const migrated = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='TBMigration'",
      )
      .get();
    assert.equal(migrated, undefined);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a newer service schema and a failed upstream patch refuse to open', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e3-compat-'));
  const file = path.join(dir, 'books.sqlite');
  const engine = await createEngine(file);
  await engine.call(admin, 'company.configure', setup);
  await engine.close();
  const db = openSqlite(file);
  ensureLedger(db);
  db.prepare(
    'INSERT INTO TBMigration (version, name, checksum, applied) VALUES (?, ?, ?, ?)',
  ).run(99, 'future', 'x'.repeat(64), new Date().toISOString());
  db.close();
  await assert.rejects(async () => {
    const newer = await createEngine(file);
    await newer.close();
    throw new Error('opened a newer service schema');
  }, /version|compatible|unsupported/i);
  const again = openSqlite(file);
  try {
    const names = tableNames(again);
    assert.ok(names.includes('TBReceipt'));
    assert.ok(names.includes('Account'));
  } finally {
    again.close();
  }
  const checksumFile = path.join(dir, 'checksum.sqlite');
  const checksumEngine = await createEngine(checksumFile);
  await checksumEngine.call(admin, 'company.configure', {
    ...setup,
    idempotencyKey: 'e3-checksum-setup',
  });
  await checksumEngine.close();
  const checksumDb = openSqlite(checksumFile);
  ensureLedger(checksumDb);
  const applied = checksumDb
    .prepare('SELECT version FROM TBMigration ORDER BY version')
    .all() as Array<{ version: number }>;
  if (applied.length) {
    checksumDb
      .prepare('UPDATE TBMigration SET checksum = ? WHERE version = ?')
      .run('0'.repeat(64), applied[0].version);
  } else {
    checksumDb
      .prepare(
        'INSERT INTO TBMigration (version, name, checksum, applied) VALUES (?, ?, ?, ?)',
      )
      .run(1, 'service-ledger', '0'.repeat(64), new Date().toISOString());
  }
  checksumDb.close();
  await assert.rejects(async () => {
    const mismatch = await createEngine(checksumFile);
    await mismatch.close();
    throw new Error('opened a checksum mismatch');
  }, /checksum|compatible/i);
  const clean = path.join(dir, 'patch.sqlite');
  const patched = await createEngine(clean);
  await patched.call(admin, 'company.configure', {
    ...setup,
    idempotencyKey: 'e3-patch-setup',
  });
  await patched.close();
  const patchDb = openSqlite(clean);
  const now = new Date().toISOString();
  patchDb
    .prepare(
      'INSERT INTO PatchRun (name, failed, version, created, modified, createdBy, modifiedBy) VALUES (?, 1, ?, ?, ?, ?, ?)',
    )
    .run('broken-patch', '0.1.0', now, now, '__SYSTEM__', '__SYSTEM__');
  patchDb.close();
  await assert.rejects(async () => {
    const failed = await createEngine(clean);
    await failed.close();
    throw new Error('opened a failed upstream patch');
  }, /patch/i);
  await rm(dir, { recursive: true, force: true });
});

test('receipts do not expire', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e3-expiry-'));
  const file = path.join(dir, 'books.sqlite');
  const engine = await createEngine(file);
  try {
    await engine.call(admin, 'company.configure', setup);
    const first = await engine.call(admin, 'document.create', party);
    const db = openSqlite(file);
    db.prepare("UPDATE TBReceipt SET created = '2020-01-01T00:00:00.000Z'").run();
    db.close();
    const replay = await engine.call(admin, 'document.create', party);
    assert.deepEqual(replay, first);
    await engine.close();
    const restarted = await createEngine(file);
    try {
      const afterRestart = await restarted.call(admin, 'document.create', party);
      assert.deepEqual(afterRestart, first);
    } finally {
      await restarted.close();
    }
  } catch (error) {
    await engine.close().catch(() => {});
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
