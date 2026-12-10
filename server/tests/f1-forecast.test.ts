import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../engine.cjs';
import type { Actor, Json } from '../contracts';

const admin: Actor = { id: 'owner', role: 'admin', kind: 'human', companyId: 'taikun' };
const writer: Actor = { ...admin, id: 'planner', role: 'bookkeeper', kind: 'agent' };
const reader: Actor = { ...admin, id: 'reviewer', role: 'reader' };
const drivers = {
  openingCashCents: 200000,
  firstMonthRevenueCents: 100000,
  monthlyRevenueGrowthBps: 1000,
  costOfRevenueBps: 2000,
  collectionLagMonths: 1,
  monthlyOperatingExpensesCents: 30000,
  personnel: [],
};
function record(value: Json) {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value;
}

test('planning persists versions and frozen results and compares cash and hiring by month', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-f1-'));
  const dbPath = path.join(dir, 'books.sqlite');
  let rejectCommit = false;
  let engine = await createEngine(dbPath, {
    beforeCommit() {
      if (rejectCommit) throw new Error('test rollback');
    },
  });
  try {
    await engine.call(admin, 'company.configure', {
      companyName: 'Forecast Test',
      fullname: 'Test Owner',
      email: 'test@example.com',
      bankName: 'Test Bank',
      fiscalYearStart: '2026-01-01',
      fiscalYearEnd: '2026-12-31',
      idempotencyKey: 'f1-setup',
    });
    const ledger = await engine.call(reader, 'document.list', {
      schema: 'AccountingLedgerEntry',
    });
    const create = {
      name: 'Base',
      startMonth: '2027-01',
      months: 3,
      drivers,
      idempotencyKey: 'f1-create',
    };
    const created = await engine.call(writer, 'forecast.scenario.create', create);
    assert.deepEqual(
      await engine.call(writer, 'forecast.scenario.create', create),
      created,
    );
    const { id } = record(record(created).result);
    const freeze = { id, expectedVersion: 1, idempotencyKey: 'f1-freeze' };
    await assert.rejects(engine.call(writer, 'forecast.scenario.freeze', freeze), {
      code: 'forbidden',
    });
    await engine.call(admin, 'forecast.scenario.freeze', freeze);
    const before = record(await engine.call(reader, 'forecast.run', { id }));
    assert.deepEqual(before.summary, {
      revenueCents: 331000,
      operatingProfitCents: 174800,
      closingCashCents: 253800,
      peakFundingNeedCents: 0,
      firstCashDeficitMonth: null,
    });
    const months = before.rows;
    assert(Array.isArray(months));
    assert.equal(record(months[0]).receiptsCents, 0);
    assert.equal(record(months[1]).receiptsCents, 100000);
    assert.equal(record(months[2]).directCostCents, 24200);

    await assert.rejects(
      engine.call(writer, 'forecast.scenario.copy', {
        id,
        expectedVersion: 1,
        name: 'Stale copy',
        idempotencyKey: 'f1-old-copy',
      }),
      { code: 'version_conflict' },
    );
    const copied = record(
      record(
        await engine.call(writer, 'forecast.scenario.copy', {
          id,
          expectedVersion: 2,
          name: 'Two February hires',
          idempotencyKey: 'f1-copy-plan',
        }),
      ).result,
    );
    assert.equal(copied.baseId, id);
    assert.equal(copied.baseVersion, 2);
    const hires = [
      {
        role: 'Engineer',
        startMonth: '2027-02',
        headcount: 2,
        monthlyCostPerPersonCents: 20000,
      },
    ];
    const update = {
      id: copied.id,
      name: copied.name,
      expectedVersion: 1,
      drivers: { ...drivers, personnel: hires },
      idempotencyKey: 'f1-update',
    };
    await assert.rejects(
      engine.call(writer, 'forecast.scenario.update', {
        ...update,
        id,
        expectedVersion: 2,
        idempotencyKey: 'f1-update-frozen',
      }),
      { code: 'forecast_frozen' },
    );
    await assert.rejects(
      engine.call(writer, 'forecast.scenario.update', {
        ...update,
        drivers: { ...drivers, personnel: [{ ...hires[0], startMonth: '2027-04' }] },
        idempotencyKey: 'f1-update-invalid',
      }),
      { code: 'hire_outside_forecast' },
    );
    rejectCommit = true;
    await assert.rejects(
      engine.call(writer, 'forecast.scenario.update', update),
      /test rollback/,
    );
    rejectCommit = false;
    assert.equal(
      record(await engine.call(reader, 'forecast.scenario.get', { id: copied.id }))
        .version,
      1,
    );
    await assert.rejects(engine.call(reader, 'forecast.scenario.update', update), {
      code: 'forbidden',
    });
    await engine.call(writer, 'forecast.scenario.update', update);
    await assert.rejects(
      engine.call(writer, 'forecast.scenario.update', {
        ...update,
        idempotencyKey: 'f1-update-again',
      }),
      { code: 'version_conflict' },
    );
    const compare = { baseId: id, scenarioId: copied.id };
    const comparison = record(await engine.call(reader, 'forecast.compare', compare));
    assert.deepEqual(comparison.delta, {
      revenueCents: 0,
      operatingProfitCents: -80000,
      closingCashCents: -80000,
      peakFundingNeedCents: 0,
    });
    const variantMonths = record(comparison.scenario).rows;
    assert(Array.isArray(variantMonths));
    assert.equal(record(variantMonths[0]).payrollCents, 0);
    assert.equal(record(variantMonths[1]).payrollCents, 40000);
    assert.equal(record(variantMonths[2]).headcount, 2);
    assert.deepEqual(
      await engine.call(reader, 'document.list', { schema: 'AccountingLedgerEntry' }),
      ledger,
    );
    await engine.close();
    engine = await createEngine(dbPath);
    assert.deepEqual(await engine.call(reader, 'forecast.run', { id }), before);
    assert.deepEqual(
      await engine.call(reader, 'forecast.compare', compare),
      comparison,
    );
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
