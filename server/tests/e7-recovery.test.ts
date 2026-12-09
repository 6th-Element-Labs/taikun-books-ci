/// <reference path="./better-sqlite3.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import os from 'os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createEngine } from '../engine.cjs';
import { Actor } from '../contracts';
import { addCredential, Authentication } from '../auth';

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

type RecordView = {
  name: string;
  version: string;
  status: string;
  data: Record<string, unknown>;
};
type WriteResult = { result: RecordView };
type Manifest = {
  filename: string;
  sha256: string;
  bytes: number;
  created: string;
  companyId: string;
  companyName: string;
  schemaVersion: number;
};
type Recovery = {
  SERVICE_SCHEMA_VERSION: number;
  hashFile: (file: string) => Promise<string>;
  inspectBook: (file: string) => {
    companyId: string;
    companyName: string;
    schemaVersion: number;
  };
  backupBook: (dataDir: string) => Promise<{ destination: string; manifest: Manifest }>;
  restoreBook: (dataDir: string, backup: string) => Promise<void>;
};
type Preflight = {
  inspectReleaseTree: (dir: string) => Promise<void>;
  applyReleaseSwitch: (options: {
    root: string;
    releaseDir: string;
    start: () => Promise<void> | void;
  }) => Promise<void>;
};

const write = (value: unknown) => value as WriteResult;

function setup(companyName: string, key: string) {
  return {
    companyName,
    fullname: 'Test Admin',
    email: 'test@example.com',
    bankName: 'Test Bank',
    fiscalYearStart: '2026-01-01',
    fiscalYearEnd: '2026-12-31',
    idempotencyKey: key,
  };
}

async function recovery(): Promise<Recovery> {
  return import(
    pathToFileURL(path.resolve('scripts/taikun/recovery.mjs')).href
  ) as Promise<Recovery>;
}

async function preflight(): Promise<Preflight> {
  return import(
    pathToFileURL(path.resolve('scripts/taikun/preflight-release.mjs')).href
  ) as Promise<Preflight>;
}

async function postJournal(
  engine: Awaited<ReturnType<typeof createEngine>>,
  key: string,
  date: string,
  actor = bookkeeper,
) {
  const created = write(
    await engine.call(actor, 'document.create', {
      schema: 'JournalEntry',
      data: {
        entryType: 'Journal Entry',
        date,
        accounts: [
          { account: 'Test Bank', debit: '25.00', credit: '0' },
          { account: 'Capital Stock', debit: '0', credit: '25.00' },
        ],
      },
      idempotencyKey: key,
    }),
  );
  return write(
    await engine.call(actor, 'document.submit', {
      schema: 'JournalEntry',
      name: created.result.name,
      expectedVersion: created.result.version,
      idempotencyKey: key + '-submit',
    }),
  );
}

async function seed(dir: string, companyName: string, key: string) {
  const file = path.join(dir, 'taikun.sqlite');
  const engine = await createEngine(file);
  try {
    await engine.call(admin, 'company.configure', setup(companyName, key));
    await engine.call(bookkeeper, 'document.create', {
      schema: 'Party',
      data: { name: key + ' Contact', role: 'Customer' },
      idempotencyKey: key + '-party',
    });
    await postJournal(engine, key + '-journal', '2026-03-01');
  } finally {
    await engine.close();
  }
  return file;
}

async function liveParties(file: string) {
  const engine = await createEngine(file);
  try {
    const parties = (await engine.call(reader, 'document.list', {
      schema: 'Party',
    })) as { records: RecordView[] };
    return parties.records.map((row) => row.name).sort();
  } finally {
    await engine.close();
  }
}

test('hashFile streams the file and matches a known digest', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e7-hash-'));
  try {
    const file = path.join(dir, 'blob.bin');
    await writeFile(file, Buffer.alloc(256 * 1024, 7));
    const expected = await new Promise<string>((resolve, reject) => {
      const digest = createHash('sha256');
      const stream = createReadStream(file);
      stream.on('data', (chunk) => digest.update(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(digest.digest('hex')));
    });
    const { hashFile } = await recovery();
    assert.equal(await hashFile(file), expected);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('online backup restores a fresh host without copying a live main file', async () => {
  const sourceDir = await mkdtemp(path.join(os.tmpdir(), 'books-e7-src-'));
  const destDir = await mkdtemp(path.join(os.tmpdir(), 'books-e7-fresh-'));
  const source = path.join(sourceDir, 'taikun.sqlite');
  await writeFile(path.join(sourceDir, 'auth.json'), '{"secrets":"must-not-copy"}');
  const engine = await createEngine(source);
  try {
    await engine.call(admin, 'company.configure', setup('Test Company', 'e7-online'));
    await engine.call(bookkeeper, 'document.create', {
      schema: 'Party',
      data: { name: 'e7-online Contact', role: 'Customer' },
      idempotencyKey: 'e7-online-party',
    });
    await postJournal(engine, 'e7-live-journal', '2026-03-01');
    const { backupBook, restoreBook, SERVICE_SCHEMA_VERSION } = await recovery();
    const shared = JSON.parse(
      await readFile(path.resolve('scripts/taikun/service-schema-version.json'), 'utf8'),
    ) as { version: number };
    const { destination, manifest } = await backupBook(sourceDir);
    assert.equal(manifest.companyId, 'taikun');
    assert.equal(manifest.companyName, 'Test Company');
    assert.equal(SERVICE_SCHEMA_VERSION, shared.version);
    assert.equal(manifest.schemaVersion, shared.version);
    assert.match(manifest.sha256, /^[a-f0-9]{64}$/);
    assert.equal(await (await recovery()).hashFile(destination), manifest.sha256);
    assert.doesNotMatch(JSON.stringify(manifest), /must-not-copy|token|secret/i);
    await restoreBook(destDir, destination);
    assert.equal(
      await readFile(path.join(destDir, 'auth.json'), 'utf8').catch(
        (error: NodeJS.ErrnoException) => error.code,
      ),
      'ENOENT',
    );
    assert.deepEqual(await liveParties(path.join(destDir, 'taikun.sqlite')), [
      'e7-online Contact',
    ]);
  } finally {
    await engine.close();
    await rm(sourceDir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
  }
});

test('restore refuses corrupt, wrong-company, wrong-version and active-owner backups', async () => {
  const alphaDir = await mkdtemp(path.join(os.tmpdir(), 'books-e7-alpha-'));
  const betaDir = await mkdtemp(path.join(os.tmpdir(), 'books-e7-beta-'));
  const { backupBook, restoreBook } = await recovery();
  try {
    await seed(alphaDir, 'Alpha Company', 'e7-alpha');
    await seed(betaDir, 'Beta Company', 'e7-beta01');
    const { destination } = await backupBook(alphaDir);
    const beta = path.join(betaDir, 'taikun.sqlite');
    const before = await readFile(beta);

    const corrupt = destination + '.corrupt';
    const bytes = Buffer.from(await readFile(destination));
    bytes[64] ^= 0xff;
    await writeFile(corrupt, bytes);
    await writeFile(corrupt + '.json', await readFile(destination + '.json'));
    await assert.rejects(() => restoreBook(betaDir, corrupt), /hash|corrupt|integrity/i);
    assert.deepEqual(await readFile(beta), before);

    await assert.rejects(
      () => restoreBook(betaDir, destination),
      /company|identity/i,
    );
    assert.deepEqual(await readFile(beta), before);

    const newer = destination + '.newer';
    await writeFile(newer, await readFile(destination));
    await writeFile(newer + '.json', await readFile(destination + '.json'));
    const db = new Database(newer);
    db.prepare(
      "INSERT INTO TBMigration (version, name, checksum, applied) VALUES (99, 'future', 'x', ?)",
    ).run(new Date().toISOString());
    db.close();
    const { hashFile } = await recovery();
    const digest = await hashFile(newer);
    const manifest = JSON.parse(await readFile(newer + '.json', 'utf8')) as Manifest;
    manifest.sha256 = digest;
    manifest.schemaVersion = 99;
    await writeFile(newer + '.json', JSON.stringify(manifest, null, 2) + '\n');
    await assert.rejects(() => restoreBook(betaDir, newer), /version|schema/i);
    assert.deepEqual(await readFile(beta), before);

    const broken = destination + '.broken';
    await writeFile(broken, bytes);
    const brokenHash = await hashFile(broken);
    const brokenManifest = JSON.parse(await readFile(destination + '.json', 'utf8')) as Manifest;
    brokenManifest.sha256 = brokenHash;
    await writeFile(broken + '.json', JSON.stringify(brokenManifest, null, 2) + '\n');
    await assert.rejects(() => restoreBook(betaDir, broken), /integrity/i);
    assert.deepEqual(await readFile(beta), before);

    const lockDir = await mkdtemp(path.join(os.tmpdir(), 'books-e7-lock-'));
    try {
      await seed(lockDir, 'Alpha Company', 'e7-lock01');
      const { destination: sameCompany } = await backupBook(alphaDir);
      const locked = path.join(lockDir, 'taikun.sqlite');
      const owner = await createEngine(locked);
      try {
        const owned = await readFile(locked);
        await assert.rejects(
          () => restoreBook(lockDir, sameCompany),
          /lock|owner|active/i,
        );
        assert.deepEqual(await readFile(locked), owned);
      } finally {
        await owner.close();
      }
    } finally {
      await rm(lockDir, { recursive: true, force: true });
    }
  } finally {
    await rm(alphaDir, { recursive: true, force: true });
    await rm(betaDir, { recursive: true, force: true });
  }
});

test('fresh-host restore removes leftover WAL and SHM files', async () => {
  const sourceDir = await mkdtemp(path.join(os.tmpdir(), 'books-e7-wal-src-'));
  const destDir = await mkdtemp(path.join(os.tmpdir(), 'books-e7-wal-dst-'));
  const { backupBook, restoreBook } = await recovery();
  try {
    await seed(sourceDir, 'Test Company', 'e7-wal001');
    const { destination } = await backupBook(sourceDir);
    await writeFile(path.join(destDir, 'taikun.sqlite-wal'), 'stale-wal');
    await writeFile(path.join(destDir, 'taikun.sqlite-shm'), 'stale-shm');
    await restoreBook(destDir, destination);
    await assert.rejects(
      () => access(path.join(destDir, 'taikun.sqlite-wal')),
      { code: 'ENOENT' },
    );
    await assert.rejects(
      () => access(path.join(destDir, 'taikun.sqlite-shm')),
      { code: 'ENOENT' },
    );
    assert.deepEqual(await liveParties(path.join(destDir, 'taikun.sqlite')), [
      'e7-wal001 Contact',
    ]);
  } finally {
    await rm(sourceDir, { recursive: true, force: true });
    await rm(destDir, { recursive: true, force: true });
  }
});

test('a replaced book keeps a verified before-restore copy', async () => {
  const firstDir = await mkdtemp(path.join(os.tmpdir(), 'books-e7-first-'));
  const secondDir = await mkdtemp(path.join(os.tmpdir(), 'books-e7-second-'));
  const { backupBook, restoreBook } = await recovery();
  try {
    await seed(firstDir, 'Test Company', 'e7-first1');
    await seed(secondDir, 'Test Company', 'e7-second');
    const firstNames = await liveParties(path.join(firstDir, 'taikun.sqlite'));
    const secondNames = await liveParties(path.join(secondDir, 'taikun.sqlite'));
    const { destination } = await backupBook(firstDir);
    await restoreBook(secondDir, destination);
    assert.deepEqual(await liveParties(path.join(secondDir, 'taikun.sqlite')), firstNames);
    assert.deepEqual(
      await liveParties(path.join(secondDir, 'taikun.sqlite.before-restore')),
      secondNames,
    );
    assert.deepEqual(firstNames, ['e7-first1 Contact']);
    assert.deepEqual(secondNames, ['e7-second Contact']);
  } finally {
    await rm(firstDir, { recursive: true, force: true });
    await rm(secondDir, { recursive: true, force: true });
  }
});

test('release preflight refuses secrets and restores the previous current on startup failure', async () => {
  const { inspectReleaseTree, applyReleaseSwitch } = await preflight();
  const dirty = await mkdtemp(path.join(os.tmpdir(), 'books-e7-dirty-'));
  const root = await mkdtemp(path.join(os.tmpdir(), 'books-e7-switch-'));
  try {
    await mkdir(path.join(dirty, 'dist/tests'), { recursive: true });
    await writeFile(path.join(dirty, 'dist/tests/secret.test.cjs'), 'test');
    await writeFile(path.join(dirty, 'auth.json'), '{}');
    await writeFile(path.join(dirty, 'taikun.sqlite'), 'not-a-release');
    await assert.rejects(() => inspectReleaseTree(dirty), /test|auth|sqlite|secret|data/i);

    const previous = path.join(root, 'releases', 'previous');
    const next = path.join(root, 'releases', 'next');
    await mkdir(previous, { recursive: true });
    await mkdir(next, { recursive: true });
    await writeFile(path.join(previous, 'ok'), 'previous');
    await writeFile(path.join(next, 'ok'), 'next');
    await writeFile(path.join(root, 'book.sqlite'), 'company-data');
    await symlink(previous, path.join(root, 'current'));
    await assert.rejects(
      () =>
        applyReleaseSwitch({
          root,
          releaseDir: next,
          start: async () => {
            throw new Error('injected startup failure');
          },
        }),
      /startup failure/,
    );
    assert.equal(await realpath(path.join(root, 'current')), await realpath(previous));
    assert.equal(await readFile(path.join(root, 'book.sqlite'), 'utf8'), 'company-data');
  } finally {
    await rm(dirty, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('full recovery restores evidence, company, workbooks and hash-only login on a fresh isolated instance', async () => {
  type FullRecovery = {
    backupFullBook: (source: string, options: { instanceId: string; revision: string }) =>
      Promise<{ bundle: string; manifest: { files: Record<string, { bytes: number; sha256: string }> } }>;
    restoreFullBook: (bundle: string, dest: string, options: { instanceId: string }) => Promise<unknown>;
  };
  const full = await import(pathToFileURL(path.resolve('scripts/taikun/full-recovery.mjs')).href) as FullRecovery;
  const root = await mkdtemp(path.join(os.tmpdir(), 'books-full-recovery-'));
  const source = path.join(root, 'pilot-original');
  const destination = path.join(root, 'pilot-restored');
  const sourceId = 'pilot-north';
  const revision = 'c'.repeat(40);
  const tenantAdmin = { ...admin, companyId: sourceId };
  await mkdir(source);
  const firstKey = await addCredential(source, 'north-accountant', 'reader', 'agent', { companyId: sourceId });
  const engine = await createEngine(path.join(source, 'taikun.sqlite'), { companyId: sourceId });
  try {
    await engine.call(tenantAdmin, 'company.configure', setup('North Pilot', 'full-recovery-setup'));
    await engine.call(tenantAdmin, 'user.create', {
      username: 'north-admin', email: 'north@example.com', password: 'synthetic-password-1234',
      groups: ['admin'], idempotencyKey: 'full-fixture-admin',
    });
    const { result: journal } = await postJournal(engine, 'full-book-journal', '2026-05-01', tenantAdmin);
    const { result: statement } = (await engine.call(tenantAdmin, 'bank.import', {
      bankAccount: 'Test Bank', format: 'csv', sourceLabel: 'May pilot statement',
      content: 'date,amount,fitid\n2026-05-01,25.00,full-recovery-cleared\n',
      idempotencyKey: 'full-recovery-statement',
    })) as { result: { lines: Array<{ name: string }> } };
    await engine.call(tenantAdmin, 'bank.match', {
      name: statement.lines[0].name, schema: 'JournalEntry', documentName: journal.name,
      idempotencyKey: 'full-recovery-match',
    });
    await engine.call(tenantAdmin, 'bank.reconcile', {
      bankAccount: 'Test Bank', statementDate: '2026-05-31', endingBalance: '25.00',
      names: [statement.lines[0].name], idempotencyKey: 'full-recovery-cleared',
    });
    const contentBase64 = Buffer.from('Synthetic recovery receipt for the journal.').toString('base64');
    const { result: evidence } = (await engine.call(tenantAdmin, 'evidence.ingest', {
      filename: 'receipt.txt', mimeType: 'text/plain', contentBase64,
      idempotencyKey: 'full-recovery-evidence',
    })) as { result: { id: string; sha256: string } };
    await engine.call(tenantAdmin, 'evidence.attach', {
      schema: 'JournalEntry', recordName: journal.name, evidenceId: evidence.id,
      idempotencyKey: 'full-recovery-evidence-link',
    });
    await engine.call(tenantAdmin, 'forecast.workbook.create', {
      name: 'Recovery workbook', idempotencyKey: 'full-recovery-workbook',
    });
    const { bundle, manifest } = await full.backupFullBook(source, { instanceId: sourceId, revision });
    const bearer = 'Bearer ' + (await readFile(firstKey, 'utf8')).trim();
    await assert.rejects(() => access(path.join(bundle, 'north-accountant.token')), { code: 'ENOENT' });
    assert.ok(manifest.files['evidence/' + evidence.sha256]);
    await assert.rejects(() => full.restoreFullBook(bundle, destination, { instanceId: 'pilot-south' }), /incompatible/);
    await full.restoreFullBook(bundle, destination, { instanceId: sourceId });
    await assert.rejects(() => full.restoreFullBook(bundle, destination, { instanceId: sourceId }), /new data directory/);
    const restored = await createEngine(path.join(destination, 'taikun.sqlite'), { companyId: sourceId });
    try {
      const auth = new Authentication(path.join(destination, 'auth.json'), sourceId);
      auth.setDirectory((hash) => restored.lookupToken(hash));
      assert.equal((await auth.bearer(bearer)).id, 'north-accountant');
      const user = await restored.verifyPassword('north@example.com', 'synthetic-password-1234');
      assert.equal(user.id, 'north-admin');
      const file = (await restored.call(tenantAdmin, 'evidence.get', { id: evidence.id })) as { contentBase64: string };
      assert.equal(file.contentBase64, contentBase64);
      const journalRead = await restored.call(tenantAdmin, 'document.get', { schema: 'JournalEntry', name: journal.name });
      assert.equal((journalRead as RecordView).status, 'Posted');
      const workbooks = await restored.call(tenantAdmin, 'forecast.workbook.list', {});
      assert.match(JSON.stringify(workbooks), /Recovery workbook/);
      const statements = await restored.call(tenantAdmin, 'bank.reconciliations', {});
      assert.equal((statements as Array<{ endingBalance: string }>)[0].endingBalance, '25.00');
    } finally {
      await restored.close();
    }
    const other = path.join(root, 'other');
    await addCredential(other, 'south-accountant', 'reader', 'agent');
    const authOther = new Authentication(path.join(other, 'auth.json'));
    await assert.rejects(() => authOther.bearer(bearer), /active access key/);
    await writeFile(path.join(bundle, 'evidence', evidence.sha256), 'bad recovery blob');
    await assert.rejects(
      () => full.restoreFullBook(bundle, path.join(root, 'corrupt-restore'), { instanceId: sourceId }),
      /evidence failed its manifest check/,
    );
  } finally {
    await engine.close();
    await rm(root, { recursive: true, force: true });
  }
});
