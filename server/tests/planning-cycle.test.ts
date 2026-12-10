import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { PDFDocument } from 'pdf-lib';
import { createEngine } from '../engine.cjs';
import type { Action, Actor, Json } from '../contracts';
import type { PlanningMapping } from '../workbook-contract';

const admin: Actor = {
  id: 'test:owner',
  role: 'admin',
  kind: 'human',
  companyId: 'taikun',
};
const agent: Actor = {
  ...admin,
  id: 'test:planner',
  role: 'bookkeeper',
  kind: 'agent',
};
const reader: Actor = { ...admin, id: 'test:reader', role: 'reader' };
const agentAdmin: Actor = { ...agent, role: 'admin' };
type Workbook = { id: string; name: string; version: number; baseId?: string };
type Versioned<T> = { result: T };
type Mapping = { config: { mapping: PlanningMapping; version: number } };
type Line = {
  line: string;
  actual: number | null;
  forecast: number | null;
  budget: number | null;
  vsForecast: { amount: number | null; percent: number | null };
  explanation: { explanation: string } | null;
};

test('posts actuals, drills to their journals, rolls the model and reviews a three-month delay', async () => {
  const engine = await createEngine(':memory:');
  const run = <T = Json>(
    actor: Actor,
    action: Action,
    args: Record<string, unknown> = {},
  ) => engine.call(actor, action, args) as Promise<T>;
  const start = '2026-01';
  async function journal(key: string, date: string, lines: string[][]) {
    const { result } = await run<Versioned<{ name: string; version: string }>>(
      agent,
      'document.create',
      {
        schema: 'JournalEntry',
        idempotencyKey: key,
        data: {
          entryType: 'Journal Entry',
          date,
          accounts: lines.map(([account, debit, credit]) => ({
            account,
            debit,
            credit,
          })),
        },
      },
    );
    return (
      await run<Versioned<{ name: string; version: string }>>(
        agent,
        'document.submit',
        {
          schema: 'JournalEntry',
          name: result.name,
          expectedVersion: result.version,
          idempotencyKey: key + '-post',
        },
      )
    ).result;
  }
  async function read(id: string, sheet: string, range: string) {
    return (
      await run<{ cells: Array<Array<{ value: Json; formula: string | null }>> }>(
        reader,
        'forecast.workbook.readCells',
        { id, sheet, range },
      )
    ).cells.map((row) => row.map((cell) => cell.value));
  }
  try {
    await run(admin, 'company.configure', {
      companyName: 'Planning test',
      fullname: 'Test Owner',
      email: 'test@example.com',
      bankName: 'Test Bank',
      fiscalYearStart: '2026-01-01',
      fiscalYearEnd: '2026-12-31',
      idempotencyKey: 'planning-cycle-company',
    });
    let { result: base } = await run<Versioned<Workbook>>(
      agent,
      'forecast.workbook.create',
      {
        name: 'Operating model fixture',
        idempotencyKey: 'cycle-create',
      },
    );
    ({ result: base } = await run<Versioned<Workbook>>(
      agent,
      'forecast.workbook.addDrivers',
      {
        id: base.id,
        expectedVersion: 1,
        startMonth: start,
        months: 6,
        idempotencyKey: 'cycle-drivers',
      },
    ));
    ({ result: base } = await run<Versioned<Workbook>>(
      agent,
      'forecast.workbook.editCells',
      {
        id: base.id,
        expectedVersion: 2,
        idempotencyKey: 'cycle-set-contract',
        cells: [
          ['B1', 1000],
          ['A5', 'Industrial fixture'],
          ['B5', 202601],
          ['C5', 12],
          ['D5', 1200],
          ['E5', 'Upfront'],
          ['F5', 1],
          ['G5', 30],
          ['A23', 'Engineer'],
          ['B23', 202603],
          ['C23', 50],
        ].map(([cell, value]) => ({ sheet: 'Operating Inputs', cell, value })),
      },
    ));
    assert.deepEqual(await read(base.id, 'Operating Statements', 'B3:D3'), [
      [100, 100, 100],
    ]);
    assert.deepEqual(await read(base.id, 'Operating Statements', 'B14:D14'), [
      [0, 1200, 0],
    ]);
    assert.deepEqual(await read(base.id, 'Operating Statements', 'B5:D5'), [
      [0, 0, 50],
    ]);
    assert.deepEqual(await read(base.id, 'Operating Statements', 'B9:D9'), [
      [970, 2140, 2060],
    ]);
    const { config } = await run<Mapping>(reader, 'forecast.workbook.planning', {
      id: base.id,
    });
    for (const line of config.mapping.lines) {
      if (line.key === 'revenue') line.accounts = ['Service Revenue'];
      if (line.key === 'delivery') line.accounts = ['Office Expenses'];
      if (line.key === 'cash') line.accounts = ['Test Bank'];
    }
    await run(agent, 'forecast.workbook.mapActuals', {
      id: base.id,
      expectedVersion: base.version,
      expectedConfigVersion: config.version,
      mapping: config.mapping,
      idempotencyKey: 'cycle-bind-accounts',
    });
    const approval = {
      id: base.id,
      expectedVersion: base.version,
      expectedConfigVersion: 2,
    };
    await assert.rejects(
      run(agentAdmin, 'forecast.workbook.approve', {
        ...approval,
        kind: 'budget',
        idempotencyKey: 'cycle-agent-approve',
      }),
      { code: 'human_approval_required' },
    );
    await run(admin, 'forecast.workbook.approve', {
      ...approval,
      kind: 'budget',
      idempotencyKey: 'cycle-budget',
    });
    await run(admin, 'forecast.workbook.approve', {
      ...approval,
      kind: 'forecast',
      idempotencyKey: 'cycle-forecast',
    });
    const variance = async () =>
      run<{ closed: boolean; rows: Line[]; forecast: { version: number } }>(
        reader,
        'forecast.workbook.variance',
        { id: base.id, month: start },
      );
    assert.equal((await variance()).closed, false);
    await journal('cycle-capital', '2026-01-01', [
      ['Test Bank', '1000', '0'],
      ['Capital Stock', '0', '1000'],
    ]);
    const sale = await journal('cycle-sale', '2026-01-06', [
      ['Test Bank', '124.50', '0'],
      ['Service Revenue', '0', '124.50'],
    ]);
    await journal('cycle-delivery', '2026-01-08', [
      ['Office Expenses', '12.20', '0'],
      ['Test Bank', '0', '12.20'],
    ]);
    const cancelled = await journal('cycle-cancelled-sale', '2026-01-09', [
      ['Test Bank', '100', '0'],
      ['Service Revenue', '0', '100'],
    ]);
    await run(admin, 'document.cancel', {
      schema: 'JournalEntry',
      name: cancelled.name,
      expectedVersion: cancelled.version,
      reason: 'Fixture void',
      idempotencyKey: 'cycle-void-sale',
    });
    await run(admin, 'period.close', {
      through: '2026-01-15',
      reason: 'Partial month fixture',
      bankException: 'Synthetic ledger without a statement fixture',
      idempotencyKey: 'cycle-partial-close',
    });
    assert.equal(
      (await variance()).rows.find((line) => line.line === 'revenue')?.actual,
      null,
    );
    await run(admin, 'period.close', {
      through: '2026-01-31',
      reason: 'Month close fixture',
      bankException: 'Synthetic ledger without a statement fixture',
      idempotencyKey: 'cycle-close',
    });
    const view = await variance();
    assert.equal(view.closed, true);
    const income = view.rows.find((line) => line.line === 'revenue')!;
    assert.equal(income.actual, 124.5);
    assert.equal(income.budget, 100);
    assert.deepEqual(income.vsForecast, { amount: 24.5, percent: 0.245 });
    assert.equal(view.rows.find((line) => line.line === 'cash')?.actual, 1112.3);
    const detail = await run<{
      total: number;
      transactions: Array<{ amount: number; referenceName: string }>;
    }>(reader, 'forecast.workbook.transactions', {
      id: base.id,
      configVersion: 2,
      month: start,
      line: 'revenue',
    });
    assert.equal(detail.total, income.actual);
    assert.deepEqual(
      detail.transactions.map((t) => [t.referenceName, t.amount]),
      [[sale.name, 124.5]],
    );
    await run(agent, 'forecast.workbook.explain', {
      ...approval,
      line: 'revenue',
      month: start,
      explanation: 'Posted revenue exceeded plan.',
      idempotencyKey: 'cycle-explanation',
    });
    assert.equal(
      (await variance()).rows.find((line) => line.line === 'revenue')?.explanation
        ?.explanation,
      'Posted revenue exceeded plan.',
    );
    const ledgerBefore = await run(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
    });
    const { result: roll } = await run<Versioned<Workbook>>(
      agent,
      'forecast.workbook.rollForward',
      {
        ...approval,
        through: start,
        name: 'February forecast draft',
        idempotencyKey: 'cycle-roll',
      },
    );
    assert.deepEqual(await read(roll.id, 'Books Roll-forward', 'B4:C4'), [
      [124.5, 100],
    ]);
    assert.deepEqual(await read(roll.id, 'Books Roll-forward', 'B10:C10'), [
      [1112.3, 2282.3],
    ]);
    const { result: whatIf } = await run<Versioned<Workbook>>(
      agent,
      'forecast.workbook.copy',
      {
        id: roll.id,
        expectedVersion: roll.version,
        name: 'Industrial three months later',
        idempotencyKey: 'cycle-what-if',
      },
    );
    const { result: edited } = await run<Versioned<Workbook>>(
      agent,
      'forecast.workbook.editCells',
      {
        id: whatIf.id,
        expectedVersion: whatIf.version,
        idempotencyKey: 'cycle-delay',
        cells: [{ sheet: 'Operating Inputs', cell: 'B5', value: 202604 }],
      },
    );
    assert.deepEqual(await read(whatIf.id, 'Operating Statements', 'B3:F3'), [
      [0, 0, 0, 100, 100],
    ]);
    assert.deepEqual(await read(whatIf.id, 'Operating Statements', 'B14:F14'), [
      [0, 0, 0, 0, 1200],
    ]);
    type Impact = {
      grossMargin: number;
      lowestCash: { month: string; amount: number };
    };
    const review = await run<{
      impact: { base: Impact; scenario: Impact };
      changes: Array<{ cell: string }>;
    }>(reader, 'forecast.workbook.review', { id: whatIf.id });
    assert.equal(review.impact.base.grossMargin, 0.7);
    assert.equal(review.impact.scenario.grossMargin, 0.7);
    assert.equal(review.impact.scenario.lowestCash.month, '2026-04');
    assert.ok(
      review.impact.scenario.lowestCash.amount < review.impact.base.lowestCash.amount,
    );
    const { versions } = await run<{
      versions: Array<{ actor: string; actorKind: string }>;
    }>(reader, 'forecast.workbook.history', { id: whatIf.id });
    assert.equal(versions[0].actor, agent.id);
    assert.equal(versions[0].actorKind, 'agent');
    await run(admin, 'forecast.workbook.approve', {
      ...approval,
      id: whatIf.id,
      expectedVersion: edited.version,
      kind: 'forecast',
      idempotencyKey: 'cycle-february-forecast',
    });
    assert.equal((await variance()).forecast.version, base.version);
    const report = await run<{
      periods: string[];
      rows: Array<{ line: string; values: number[] }>;
      board: { variances: unknown[] };
    }>(reader, 'forecast.workbook.report', { id: whatIf.id, interval: 'quarter' });
    assert.deepEqual(report.periods, ['2026 Q1', '2026 Q2']);
    assert.equal(report.rows.find((line) => line.line === 'revenue')?.values[0], 124.5);
    assert.ok(report.board.variances.length);
    const excel = await run<{ contentBase64: string }>(
      reader,
      'forecast.workbook.export',
      { id: whatIf.id, format: 'xlsx' },
    );
    const file = new ExcelJS.Workbook();
    const bytes = Buffer.from(excel.contentBase64, 'base64');
    await file.xlsx.load(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
    assert.equal(file.getWorksheet('Operating Statements')?.getCell('E3').result, 100);
    assert.ok(file.getWorksheet('Operating Statements')?.getCell('E3').formula);
    const pdf = await run<{ contentBase64: string }>(
      reader,
      'forecast.workbook.export',
      { id: whatIf.id, format: 'pdf' },
    );
    assert.equal(
      (await PDFDocument.load(Buffer.from(pdf.contentBase64, 'base64'))).getPageCount(),
      1,
    );
    await run(agent, 'forecast.workbook.restore', {
      id: whatIf.id,
      expectedVersion: edited.version,
      version: 1,
      idempotencyKey: 'cycle-restore',
    });
    assert.deepEqual(await read(whatIf.id, 'Operating Inputs', 'B5'), [[202601]]);
    assert.deepEqual(
      await run(reader, 'document.list', { schema: 'AccountingLedgerEntry' }),
      ledgerBefore,
    );
  } finally {
    await engine.close();
  }
});
