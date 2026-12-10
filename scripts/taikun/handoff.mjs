import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

export async function readServiceLimits() {
  const unit = await readFile(path.resolve('deploy/taikun-books.service'), 'utf8');
  const oldSpace = unit.match(/--max-old-space-size=(\d+)/);
  const memoryMax = unit.match(/^MemoryMax=(\d+)M$/m);
  if (!oldSpace || !memoryMax)
    throw new Error('deploy/taikun-books.service must set --max-old-space-size and MemoryMax');
  return {
    maxOldSpaceMb: Number(oldSpace[1]),
    memoryMaxMb: Number(memoryMax[1]),
    deploymentMb: 1024,
  };
}

export async function collectHandoff() {
  const limits = await readServiceLimits();
  const schema = JSON.parse(
    await readFile(
      path.resolve('scripts/taikun/service-schema-version.json'),
      'utf8',
    ),
  );
  const dirty = git(['status', '--porcelain', '--untracked-files=normal']);
  return {
    increment: 'E1-E8',
    sourceSha: git(['rev-parse', 'HEAD']),
    sourceTree: git(['rev-parse', 'HEAD^{tree}']),
    dirtyTree: Boolean(dirty),
    serviceSchemaVersion: schema.version,
    actions: [
      'company.status',
      'company.configure',
      'schema.list',
      'schema.get',
      'document.list',
      'document.get',
      'document.create',
      'document.update',
      'document.submit',
      'document.cancel',
      'report.list',
      'report.run',
      'report.export',
      'forecast.scenario.list',
      'forecast.scenario.get',
      'forecast.scenario.create',
      'forecast.scenario.copy',
      'forecast.scenario.update',
      'forecast.scenario.freeze',
      'forecast.run',
      'forecast.compare',
      'forecast.workbook.list',
      'forecast.workbook.get',
      'forecast.workbook.readCells',
      'forecast.workbook.create',
      'forecast.workbook.import',
      'forecast.workbook.save',
      'forecast.workbook.editCells',
      'forecast.workbook.copy',
      'forecast.workbook.planning',
      'forecast.workbook.mapActuals',
      'forecast.workbook.variance',
      'forecast.workbook.transactions',
      'forecast.workbook.explain',
      'forecast.workbook.rollForward',
      'forecast.workbook.history',
      'forecast.workbook.review',
      'forecast.workbook.restore',
      'forecast.workbook.approve',
      'forecast.workbook.addDrivers',
      'forecast.workbook.report',
      'forecast.workbook.export',
      'forecast.workbook.compare',
      'migration.opening.preview',
      'migration.opening.post',
      'period.list',
      'period.close',
      'period.year_end',
      'audit.list',
      'connections.status',
      'model.usage',
      'bank.import',
      'bank.sync',
      'bank.list',
      'bank.suggest',
      'bank.match',
      'bank.bill.list',
      'bank.bill.apply',
      'bank.add',
      'bank.exclude',
      'bank.include',
      'bank.reconcile',
      'bank.reconciliations',
      'mail.poll',
      'mail.list',
      'mail.intake.list',
      'mail.intake.metrics',
      'mail.intake.retry',
      'mail.intake.original',
      'evidence.ingest',
      'evidence.list',
      'evidence.get',
      'evidence.attach',
      'evidence.detach',
      'expense.draft.list',
      'expense.draft.get',
      'expense.draft.linkBill',
      'expense.draft.preview',
      'expense.funding.get',
      'expense.funding.configure',
      'expense.draft.sync',
      'expense.draft.update',
      'expense.draft.withdraw',
      'expense.draft.accept',
      'expense.draft.reject',
      'expense.draft.extract',
      'expense.bill.rules',
      'expense.bill.rule.save',
      'expense.bill.batch.list',
      'expense.bill.batch.approve',
      'user.list',
      'user.get',
      'user.create',
      'user.invite',
      'user.update',
      'user.disable',
      'user.resetPassword',
      'user.createToken',
      'me.get',
      'me.changePassword',
      'me.tokens.list',
      'me.tokens.create',
      'me.tokens.revoke',
    ],
    reports: ['GeneralLedger', 'TrialBalance', 'ProfitAndLoss', 'BalanceSheet', 'AgedReceivables', 'AgedPayables'],
    reproduce: ['npm run check', 'git diff --check', 'node scripts/taikun/handoff.mjs'],
    resourceUse: {
      ...limits,
      queueEvidence:
        'server/tests/e2-recovery.test.ts: the FIFO queue admits 32 waiting jobs and refuses the next',
      fixtureEvidence:
        'server/tests/e8-handoff.test.ts runs the fixture in a child under the unit --max-old-space-size and asserts peak rss below MemoryMax and peak heap below the old-space limit',
    },
    schemaNotes: {
      receiptKeys: 'composite actor plus idempotencyKey; physical key v2:sha256',
      noReceiptExpiry: true,
    },
    contractChanges: [
      {
        package: 'E1',
        summary: 'Role-specific discovery, shared errors, and server-owned execution context',
      },
      {
        package: 'E2',
        summary: 'Single owner lock, queue of 32 waiting jobs, and crash or cache recovery',
      },
      {
        package: 'E3',
        summary: 'Versioned service migrations and composite durable receipt keys',
      },
      {
        package: 'E4',
        summary: 'Cancel reason, strict dates, and attempt versus committed audit rows',
      },
      {
        package: 'E5',
        summary: 'Atomic credential delivery, collision-free paths, and queued revalidation',
      },
      {
        package: 'E6',
        summary: 'Read purity, strict report filters, and independent US-chart fixtures',
      },
      {
        package: 'E7',
        summary: 'Streaming backup hash, identity checks, fresh-host restore, and release rollback',
      },
      {
        package: 'E8',
        summary: 'Reproducible handoff, exact source SHA, and resource-use evidence',
      },
      {
        package: 'U1',
        summary: 'Named users, sign-in, invitations, and per-user agent credentials',
      },
    ],
    remainingGaps: [
      { id: 'YE1', summary: 'Year-end close is deployed; a live close is not posted' },
      { id: 'US2', summary: 'A live file that still uses old chart names is not rebuilt here' },
      {
        id: 'banking',
        summary:
          'File import, Match, Add, Exclude, and Reconcile are deployed. Live gateway, Auto-Add, and a real SVB import are not started',
      },
      {
        id: 'documents',
        summary:
          'Evidence store and inbound poll are deployed and books@taikunai.com intake is live over IMAP. LLM extraction and ledger post from mail are out',
      },
      { id: 'qbo', summary: 'QuickBooks Online export is out of this increment' },
      {
        id: 'deploy',
        summary:
          'Implementation is not deployment. Documents and email were released as dbee998 on 2026-09-15; later revisions repeat the named release step',
      },
      {
        id: 'off-host-backup',
        summary: 'Local SQLite backups are not protection against loss of the VM',
      },
      {
        id: 'shareholder-note',
        summary:
          'Founder-paid advances 2023 to 2026-09-11 are posted as 1,456 journal entries against Shareholder Loan – S. Ridder (531,746.40). The promissory note is a draft: Schedule A must be corrected to that figure, a rate not below the September 2026 mid-term AFR (4.49%) set, and interest is not accrued until it is signed',
      },
      { id: 'cash-flow', summary: 'Cash flow is not an admitted report' },
      { id: 'aged-ar-ap', summary: 'Aged AR and AP reports are not admitted' },
      {
        id: 'receipts',
        summary: 'Per-user receipts and extraction are not started',
      },
    ],
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await collectHandoff(), null, 2));
