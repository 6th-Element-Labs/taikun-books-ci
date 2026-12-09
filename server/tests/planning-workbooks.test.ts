import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { createEngine } from '../engine.cjs';
import type { Action, Actor, Json } from '../contracts';

const admin: Actor = { id: 'owner', role: 'admin', kind: 'human', companyId: 'taikun' };
const agent: Actor = {
  ...admin,
  id: 'test:planning-agent',
  role: 'bookkeeper',
  kind: 'agent',
};
const reader: Actor = { ...admin, id: 'test:reader', role: 'reader' };
function record(value: Json) {
  assert(value && typeof value === 'object' && !Array.isArray(value));
  return value;
}

test('imports worksheets and formulas, recalculates AI and browser edits, then compares an independent copy', async () => {
  const engine = await createEngine(':memory:');
  const call = (actor: Actor, action: Action, input: Record<string, unknown> = {}) =>
    engine.call(actor, action, input).then(record);
  try {
    await call(admin, 'company.configure', {
      companyName: 'Test Books',
      fullname: 'Test Owner',
      email: 'test@example.com',
      bankName: 'Test Bank',
      fiscalYearStart: '2026-01-01',
      fiscalYearEnd: '2026-12-31',
      idempotencyKey: 'workbook-setup',
    });
    const ledger = await engine.call(admin, 'document.list', {
      schema: 'AccountingLedgerEntry',
    });
    const file = new ExcelJS.Workbook();
    const inputs = file.addWorksheet('Assumptions');
    inputs.getCell('A1').value = 25;
    inputs.getCell('A2').value = true;
    const forecast = file.addWorksheet('Forecast');
    forecast.getCell('B2').value = { formula: 'Assumptions!A1*4', result: 29 };
    forecast.getCell('B2').numFmt = '$#,##0.00';
    const payload = {
      filename: 'Planning example.xlsx',
      contentBase64: Buffer.from(await file.xlsx.writeBuffer()).toString('base64'),
      idempotencyKey: 'workbook-upload',
    };
    const imported = await call(agent, 'forecast.workbook.import', payload);
    assert.deepEqual(await call(agent, 'forecast.workbook.import', payload), imported);
    const base = record(imported.result);
    assert.equal(base.name, 'Planning example');
    const baseId = base.id;
    const read = async (id: Json, sheet: string, range: string) =>
      (await call(reader, 'forecast.workbook.readCells', { id, sheet, range })).cells;
    assert.deepEqual(await read(baseId, 'Forecast', 'B2'), [
      [{ cell: 'B2', value: 100, formula: '=Assumptions!A1*4' }],
    ]);
    assert.deepEqual(await read(baseId, 'Assumptions', 'A2'), [
      [{ cell: 'A2', value: true, formula: null }],
    ]);
    const workbook = await call(reader, 'forecast.workbook.get', { id: baseId });
    const snapshot = record(workbook.snapshot);
    const sheets = record(snapshot.sheets);
    assert.equal(Object.keys(sheets).length, 2);
    const importedCell = record(
      record(record(record(sheets['sheet-2']).cellData)['1'])['1'],
    );
    assert.deepEqual(importedCell.s, { n: { pattern: '$#,##0.00' } });
    assert.equal(
      (await call(reader, 'forecast.workbook.get', { id: baseId, knownVersion: 1 }))
        .snapshot,
      null,
    );
    const copy = record(
      (
        await call(agent, 'forecast.workbook.copy', {
          id: baseId,
          expectedVersion: 1,
          name: 'Price sensitivity',
          idempotencyKey: 'workbook-copy',
        })
      ).result,
    );
    const edit = {
      id: copy.id,
      expectedVersion: 1,
      cells: [
        { sheet: 'Assumptions', cell: 'A1', value: 30 },
        { sheet: 'Forecast', cell: 'B3', formula: '=B2+10' },
      ],
      idempotencyKey: 'workbook-edit',
    };
    await assert.rejects(call(reader, 'forecast.workbook.editCells', edit), {
      code: 'forbidden',
    });
    await call(agent, 'forecast.workbook.editCells', edit);
    assert.deepEqual(await read(copy.id, 'Forecast', 'B2:B3'), [
      [{ cell: 'B2', value: 120, formula: '=Assumptions!A1*4' }],
      [{ cell: 'B3', value: 130, formula: '=B2+10' }],
    ]);
    await assert.rejects(
      call(agent, 'forecast.workbook.editCells', {
        ...edit,
        idempotencyKey: 'workbook-stale-edit',
      }),
      { code: 'version_conflict' },
    );
    const current = await call(reader, 'forecast.workbook.get', { id: copy.id });
    const changed = record(current.snapshot);
    record(
      record(record(record(record(changed.sheets)['sheet-2']).cellData)['2'])['1'],
    ).f = '=B2+20';
    await call(agent, 'forecast.workbook.save', {
      id: copy.id,
      expectedVersion: 2,
      snapshotJson: JSON.stringify(changed),
      idempotencyKey: 'workbook-browser-save',
    });
    assert.deepEqual(await read(copy.id, 'Forecast', 'B3'), [
      [{ cell: 'B3', value: 140, formula: '=B2+20' }],
    ]);
    assert.deepEqual(await read(baseId, 'Forecast', 'B2'), [
      [{ cell: 'B2', value: 100, formula: '=Assumptions!A1*4' }],
    ]);
    const comparison = await call(reader, 'forecast.workbook.compare', {
      baseId,
      scenarioId: copy.id,
    });
    const changes = comparison.changes;
    assert(Array.isArray(changes));
    assert.equal(changes.length, 3);
    assert.equal(record(changes[1]).delta, 20);
    assert.equal(record(changes[2]).cell, 'B3');
    assert.deepEqual(
      await engine.call(admin, 'document.list', { schema: 'AccountingLedgerEntry' }),
      ledger,
    );
  } finally {
    await engine.close();
  }
});
