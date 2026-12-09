/// <reference path="./better-sqlite3.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'os';
import path from 'node:path';
import { fingerprint, parseBankFile } from '../engine/bank-parse';
import { createEngine } from '../engine.cjs';
import { Actor } from '../contracts';

const csv = `date,amount,payee,memo,fitid
2026-03-02,-40.00,Staples,Paper,fit-1
03/03/2026,"$1,250.00","Acme, Inc","Invoice ""42""",fit-2
2026-03-04,(12.5),Parking,,
`;

const ofx = `OFXHEADER:100
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260302120000
<TRNAMT>-40.00
<FITID>fit-1
<NAME>Staples
<MEMO>Paper
</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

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
  idempotencyKey: 'b1-setup',
};

test('csv honors quoted fields and parses money as two-decimal strings', () => {
  const rows = parseBankFile('csv', csv);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    date: '2026-03-02',
    amount: '-40.00',
    payee: 'Staples',
    memo: 'Paper',
    fitId: 'fit-1',
    raw: '2026-03-02|-40.00|Staples|Paper|fit-1',
    ordinal: 1,
  });
  assert.equal(rows[1].date, '2026-03-03');
  assert.equal(rows[1].amount, '1250.00');
  assert.equal(rows[1].payee, 'Acme, Inc');
  assert.equal(rows[1].memo, 'Invoice "42"');
  assert.equal(rows[2].amount, '-12.50');
  assert.equal(rows[2].fitId, '');
});

test('ofx parses the same line as csv', () => {
  const ofxRows = parseBankFile('ofx', ofx);
  assert.equal(ofxRows.length, 1);
  assert.equal(ofxRows[0].fitId, 'fit-1');
  assert.equal(ofxRows[0].amount, '-40.00');
  assert.equal(ofxRows[0].date, '2026-03-02');
  assert.equal(ofxRows[0].payee, 'Staples');
});

test('the same account, date, amount and FITID share one fingerprint', () => {
  const line = parseBankFile('csv', csv)[0];
  assert.equal(fingerprint('Test Bank', line), fingerprint('Test Bank', { ...line }));
  assert.notEqual(fingerprint('Test Bank', line), fingerprint('Other Bank', line));
  assert.equal(
    fingerprint('Test Bank', line),
    fingerprint('Test Bank', parseBankFile('ofx', ofx)[0]),
    'csv and ofx rows for the same FITID are the same bank event',
  );
});

test('identical rows without a FITID are distinct within a file and replay across files', () => {
  const file = 'date,amount,payee\n2026-03-05,-5.00,Coffee\n2026-03-05,-5.00,Coffee\n';
  const rows = parseBankFile('csv', file);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].ordinal, 1);
  assert.equal(rows[1].ordinal, 2);
  assert.notEqual(fingerprint('Test Bank', rows[0]), fingerprint('Test Bank', rows[1]));
  const again = parseBankFile('csv', file);
  assert.equal(fingerprint('Test Bank', again[1]), fingerprint('Test Bank', rows[1]));
});

test('a csv without date or amount is refused', () => {
  assert.throws(() => parseBankFile('csv', 'payee\nStaples\n'), /date|amount/i);
});

test('a bad row refuses the whole file', () => {
  assert.throws(() => parseBankFile('csv', 'date,amount\n02/31/2026,-1.00\n'), /date/i);
  assert.throws(
    () => parseBankFile('csv', 'date,amount\n2026-03-02,-40.00\nnot-a-date,1.00\n'),
    /date/i,
  );
  assert.throws(() => parseBankFile('csv', 'date,amount\n2026-03-02,1.005\n'), /amount/i);
  assert.throws(() => parseBankFile('csv', 'date,amount\n2026-03-02,0.00\n'), /amount/i);
  assert.throws(
    () => parseBankFile('csv', 'date,amount,payee\n2026-03-02,-1.00\n'),
    /column|ragged/i,
  );
  assert.throws(() => parseBankFile('csv', 'date,amount\n2026-03-02,"unterminated\n'), /quote/i);
});

test('import stores review lines and does not write the ledger', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b1-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const before = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 1,
    })) as { total: number };
    const first = (
      await engine.call(bookkeeper, 'bank.import', {
        bankAccount: 'Test Bank',
        format: 'csv',
        sourceLabel: 'march.csv',
        content: 'date,amount,payee,memo,fitid\n2026-03-02,-40.00,Staples,Paper,fit-1\n',
        idempotencyKey: 'b1-imp-1',
      })
    ) as { result: { inserted: number; replayed: number } };
    assert.equal(first.result.inserted, 1);
    assert.equal(first.result.replayed, 0);
    const replay = (
      await engine.call(bookkeeper, 'bank.import', {
        bankAccount: 'Test Bank',
        format: 'csv',
        sourceLabel: 'march-again.csv',
        content: 'date,amount,payee,memo,fitid\n2026-03-02,-40.00,Staples,Paper,fit-1\n',
        idempotencyKey: 'b1-imp-2',
      })
    ) as { result: { inserted: number; replayed: number } };
    assert.equal(replay.result.inserted, 0);
    assert.equal(replay.result.replayed, 1);
    const listed = (await engine.call(reader, 'bank.list', {
      status: 'review',
      limit: 200,
    })) as { records: Array<{ status: string }>; total: number };
    assert.equal(listed.total, 1);
    assert.equal(listed.records[0].status, 'review');
    const after = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 1,
    })) as { total: number };
    assert.equal(after.total, before.total);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a reader cannot import and a missing bank account is refused', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b1-auth-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    await assert.rejects(
      () =>
        engine.call(reader, 'bank.import', {
          bankAccount: 'Test Bank',
          format: 'csv',
          sourceLabel: 'x.csv',
          content: 'date,amount\n2026-03-02,-1.00\n',
          idempotencyKey: 'b1-reader',
        }),
      (error: Error & { status?: number }) => error.status === 403,
    );
    await assert.rejects(
      () =>
        engine.call(bookkeeper, 'bank.import', {
          bankAccount: 'No Such Bank',
          format: 'csv',
          sourceLabel: 'x.csv',
          content: 'date,amount\n2026-03-02,-1.00\n',
          idempotencyKey: 'b1-bad-bank',
        }),
      /bank/i,
    );
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('connections.status reports admitted import and review count', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-b1-conn-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const empty = (await engine.call(reader, 'connections.status', {})) as {
      importAdmitted: boolean;
      reviewCount: number;
      lastImportAt: string | null;
      paths: Array<{ id: string; status: string }>;
    };
    assert.equal(empty.importAdmitted, true);
    assert.equal(empty.reviewCount, 0);
    assert.equal(empty.lastImportAt, null);
    assert.ok(empty.paths.some((p) => p.id === 'bank-import' && p.status === 'admitted'));
    await engine.call(bookkeeper, 'bank.import', {
      bankAccount: 'Test Bank',
      format: 'csv',
      sourceLabel: 'c.csv',
      content: 'date,amount,fitid\n2026-03-02,-40.00,fit-1\n',
      idempotencyKey: 'b1-conn-1',
    });
    const after = (await engine.call(reader, 'connections.status', {})) as {
      reviewCount: number;
      lastImportAt: string | null;
    };
    assert.equal(after.reviewCount, 1);
    assert.ok(after.lastImportAt);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
