/// <reference path="./better-sqlite3.d.ts" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import os from 'os';
import path from 'node:path';
import { createEngine } from '../engine.cjs';
import { Actor, actions } from '../contracts';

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

type RecordView = { name: string; version: string; data: Record<string, unknown> };
type WriteResult = { result: RecordView };
type ListResult = { records: RecordView[]; total: number };
type Handoff = {
  increment: string;
  sourceSha: string;
  sourceTree: string;
  dirtyTree: boolean;
  serviceSchemaVersion: number;
  actions: string[];
  reports: string[];
  reproduce: string[];
  resourceUse: {
    maxOldSpaceMb: number;
    memoryMaxMb: number;
    deploymentMb: number;
    queueEvidence: string;
    fixtureEvidence: string;
  };
  contractChanges: Array<{ package: string; summary: string }>;
  schemaNotes: { receiptKeys: string; noReceiptExpiry: boolean };
  remainingGaps: Array<{ id: string; summary: string }>;
};

const sampleMemory = (peak: { rss: number; heapUsed: number; external: number }) => {
  const used = process.memoryUsage();
  peak.rss = Math.max(peak.rss, used.rss);
  peak.heapUsed = Math.max(peak.heapUsed, used.heapUsed);
  peak.external = Math.max(peak.external, used.external);
};

const write = (value: unknown) => value as WriteResult;
const YEAR = { fromDate: '2026-01-01', toDate: '2026-12-31' };
const YEARLY = {
  basedOn: 'Until Date',
  toDate: '2026-12-31',
  count: 1,
  periodicity: 'Yearly',
};

type Limits = { maxOldSpaceMb: number; memoryMaxMb: number; deploymentMb: number };
type HandoffModule = {
  collectHandoff: () => Promise<Handoff>;
  readServiceLimits: () => Promise<Limits>;
};
async function handoff(): Promise<HandoffModule> {
  return import(
    pathToFileURL(path.resolve('scripts/taikun/handoff.mjs')).href
  ) as Promise<HandoffModule>;
}

type ResourceUse = {
  peakRss: number;
  peakHeapUsed: number;
  peakExternal: number;
  fixtureMs: number;
  reportMs: Record<string, number>;
  ledgerTotal: number;
  journalTotal: number;
  partyTotal: number;
};
const FIXTURE_CHILD = 'E8_FIXTURE_CHILD';
const MB = 1024 * 1024;

test('handoff records the source SHA, contract notes and remaining gaps', async () => {
  const { collectHandoff, readServiceLimits } = await handoff();
  const evidence = await collectHandoff();
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], {
    encoding: 'utf8',
  }).trim();
  const schema = JSON.parse(
    await readFile(path.resolve('scripts/taikun/service-schema-version.json'), 'utf8'),
  ) as { version: number };
  assert.equal(evidence.increment, 'E1-E8');
  assert.equal(evidence.sourceSha, sha);
  assert.equal(evidence.sourceTree, tree);
  assert.equal(evidence.serviceSchemaVersion, schema.version);
  assert.deepEqual(evidence.actions, [...actions]);
  assert.deepEqual(evidence.reports, [
    'GeneralLedger',
    'TrialBalance',
    'ProfitAndLoss',
    'BalanceSheet',
    'AgedReceivables',
    'AgedPayables',
  ]);
  const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
    encoding: 'utf8',
  }).trim();
  assert.equal(evidence.dirtyTree, Boolean(dirty));
  assert.ok(evidence.reproduce.includes('npm run check'));
  assert.ok(evidence.reproduce.includes('node scripts/taikun/handoff.mjs'));
  const limits = await readServiceLimits();
  assert.deepEqual(limits, { maxOldSpaceMb: 384, memoryMaxMb: 640, deploymentMb: 1024 });
  assert.equal(evidence.resourceUse.maxOldSpaceMb, limits.maxOldSpaceMb);
  assert.equal(evidence.resourceUse.memoryMaxMb, limits.memoryMaxMb);
  assert.equal(evidence.resourceUse.deploymentMb, limits.deploymentMb);
  assert.ok(
    limits.memoryMaxMb > limits.maxOldSpaceMb + 128,
    'MemoryMax leaves room for code, external buffers and SQLite above the heap',
  );
  assert.match(evidence.resourceUse.queueEvidence, /e2-recovery|32 waiting/i);
  assert.match(evidence.resourceUse.fixtureEvidence, /peak rss|e8-handoff/i);
  assert.equal(evidence.schemaNotes.noReceiptExpiry, true);
  assert.match(evidence.schemaNotes.receiptKeys, /composite|actor|idempotency/i);
  const packages = evidence.contractChanges.map((item) => item.package);
  for (const id of ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8'])
    assert.ok(packages.includes(id), `missing contract note for ${id}`);
  const gaps = evidence.remainingGaps.map((item) => item.id);
  for (const id of [
    'YE1',
    'US2',
    'banking',
    'documents',
    'qbo',
    'deploy',
    'off-host-backup',
    'shareholder-note',
    'cash-flow',
    'aged-ar-ap',
  ])
    assert.ok(gaps.includes(id), `missing remaining gap ${id}`);
  const { actions: _actions, ...publicEvidence } = evidence;
  assert.doesNotMatch(
    JSON.stringify(publicEvidence),
    /token|password|secret|BEGIN [A-Z]+ PRIVATE KEY/i,
  );
  const doc = await readFile(
    path.resolve('docs/handoff/2026-09-14-e8-engine-increment.md'),
    'utf8',
  );
  assert.match(doc, /E1-E8|E8/);
  assert.match(doc, /npm run check/);
  assert.match(doc, /YE1/);
  assert.match(doc, /not deploy|not a live|implementation is not deployment/i);
  assert.match(doc, /3 to 500|3-500/);
  assert.match(doc, /400/);
});

test(
  'resource fixture fits the production unit memory limits',
  { skip: Boolean(process.env[FIXTURE_CHILD]) },
  async () => {
    const { readServiceLimits } = await handoff();
    const limits = await readServiceLimits();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      [FIXTURE_CHILD]: '1',
      NODE_OPTIONS: `--max-old-space-size=${limits.maxOldSpaceMb}`,
    };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(
      process.execPath,
      ['--test', '--test-name-pattern=resource fixture holds', __filename],
      { encoding: 'utf8', timeout: 240000, env },
    );
    assert.equal(child.status, 0, `fixture child failed:\n${child.stdout}\n${child.stderr}`);
    // The TAP reporter (non-TTY, CI) prefixes console output with "# "; match the object itself.
    const match = child.stdout.match(/\{"e8ResourceUse":.*\}/);
    assert.ok(match, `fixture child printed e8ResourceUse:\n${child.stdout}`);
    const use = (JSON.parse(match[0]) as { e8ResourceUse: ResourceUse }).e8ResourceUse;
    console.log(JSON.stringify({ e8ResourceUseUnderUnitLimits: { ...use, limits } }));
    assert.equal(use.ledgerTotal, 2006);
    assert.ok(
      use.peakHeapUsed < limits.maxOldSpaceMb * MB,
      `peak heap ${use.peakHeapUsed} under --max-old-space-size=${limits.maxOldSpaceMb}`,
    );
    assert.ok(
      use.peakRss < limits.memoryMaxMb * MB,
      `peak rss ${use.peakRss} under MemoryMax=${limits.memoryMaxMb}M`,
    );
  },
);

test('resource fixture holds a 200-child write, 200-row reads and 1000 journals', async (t) => {
  if (!process.env[FIXTURE_CHILD]) return t.skip('runs in the child under the unit heap flag');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e8-resource-'));
  const engine = await createEngine(path.join(dir, 'taikun.sqlite'));
  const started = Date.now();
  const peak = { rss: 0, heapUsed: 0, external: 0 };
  const reportMs: Record<string, number> = {};
  sampleMemory(peak);
  try {
    await engine.call(admin, 'company.configure', {
      companyName: 'Test Company',
      fullname: 'Test Admin',
      email: 'test@example.com',
      bankName: 'Test Bank',
      fiscalYearStart: '2026-01-01',
      fiscalYearEnd: '2026-12-31',
      idempotencyKey: 'e8-setup1',
    });
    for (let i = 1; i <= 200; i += 1)
      await engine.call(bookkeeper, 'document.create', {
        schema: 'Party',
        data: { name: `E8 Party ${String(i).padStart(3, '0')}`, role: 'Customer' },
        idempotencyKey: `e8-party-${String(i).padStart(3, '0')}`,
      });
    const childLines = Array.from({ length: 200 }, (_, index) =>
      index < 100
        ? { account: 'Test Bank', debit: '1.00', credit: '0' }
        : { account: 'Capital Stock', debit: '0', credit: '1.00' },
    );
    const child = write(
      await engine.call(bookkeeper, 'document.create', {
        schema: 'JournalEntry',
        data: {
          entryType: 'Journal Entry',
          date: '2026-01-02',
          accounts: childLines,
        },
        idempotencyKey: 'e8-child1',
      }),
    );
    assert.equal((child.result.data.accounts as unknown[]).length, 200);
    await engine.call(bookkeeper, 'document.submit', {
      schema: 'JournalEntry',
      name: child.result.name,
      expectedVersion: child.result.version,
      idempotencyKey: 'e8-child1-submit',
    });
    const income = write(
      await engine.call(bookkeeper, 'document.create', {
        schema: 'JournalEntry',
        data: {
          entryType: 'Journal Entry',
          date: '2026-03-01',
          accounts: [
            { account: 'Accounts Receivable', debit: '10.00', credit: '0' },
            { account: 'Service Revenue', debit: '0', credit: '10.00' },
          ],
        },
        idempotencyKey: 'e8-income',
      }),
    );
    await engine.call(bookkeeper, 'document.submit', {
      schema: 'JournalEntry',
      name: income.result.name,
      expectedVersion: income.result.version,
      idempotencyKey: 'e8-income-submit',
    });
    const expense = write(
      await engine.call(bookkeeper, 'document.create', {
        schema: 'JournalEntry',
        data: {
          entryType: 'Journal Entry',
          date: '2026-03-10',
          accounts: [
            { account: 'Office Expenses', debit: '4.00', credit: '0' },
            { account: 'Test Bank', debit: '0', credit: '4.00' },
          ],
        },
        idempotencyKey: 'e8-expense',
      }),
    );
    await engine.call(bookkeeper, 'document.submit', {
      schema: 'JournalEntry',
      name: expense.result.name,
      expectedVersion: expense.result.version,
      idempotencyKey: 'e8-expense-submit',
    });
    for (let i = 1; i <= 1000; i += 1) {
      if (i % 50 === 1) sampleMemory(peak);
      const created = write(
        await engine.call(bookkeeper, 'document.create', {
          schema: 'JournalEntry',
          data: {
            entryType: 'Journal Entry',
            date: '2026-06-15',
            accounts: [
              { account: 'Test Bank', debit: '2.00', credit: '0' },
              { account: 'Capital Stock', debit: '0', credit: '2.00' },
            ],
          },
          idempotencyKey: `e8j${String(i).padStart(5, '0')}`,
        }),
      );
      await engine.call(bookkeeper, 'document.submit', {
        schema: 'JournalEntry',
        name: created.result.name,
        expectedVersion: created.result.version,
        idempotencyKey: `e8s${String(i).padStart(5, '0')}`,
      });
    }
    const journals = (await engine.call(reader, 'document.list', {
      schema: 'JournalEntry',
      limit: 200,
    })) as ListResult;
    assert.equal(journals.records.length, 200);
    assert.equal(journals.total, 1003);
    const parties = (await engine.call(reader, 'document.list', {
      schema: 'Party',
      limit: 200,
    })) as ListResult;
    assert.equal(parties.records.length, 200);
    assert.equal(parties.total, 200);
    const ledger = (await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
      limit: 1,
    })) as ListResult;
    assert.equal(
      ledger.total,
      2006,
      '1,000 two-line journals, income, expense, and the collapsed 200-child posting',
    );
    for (const [report, filters] of [
      ['GeneralLedger', YEAR],
      ['TrialBalance', YEAR],
      ['ProfitAndLoss', YEARLY],
      ['BalanceSheet', YEARLY],
    ] as const) {
      const startedReport = Date.now();
      const result = (await engine.call(reader, 'report.run', {
        report,
        filters,
      })) as { rows: unknown[] };
      const elapsed = Date.now() - startedReport;
      reportMs[report] = elapsed;
      assert.ok(Array.isArray(result.rows));
      assert.ok(result.rows.length > 0, `${report} must return rows`);
      assert.ok(elapsed < 30000, `${report} stayed under 30s`);
      sampleMemory(peak);
    }
    sampleMemory(peak);
    const fixtureMs = Date.now() - started;
    console.log(
      JSON.stringify({
        e8ResourceUse: {
          peakRss: peak.rss,
          peakHeapUsed: peak.heapUsed,
          peakExternal: peak.external,
          fixtureMs,
          reportMs,
          ledgerTotal: ledger.total,
          journalTotal: journals.total,
          partyTotal: parties.total,
        },
      }),
    );
    assert.ok(peak.rss > 0);
    assert.ok(fixtureMs < 180000, 'resource fixture stayed under 3 minutes');
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
