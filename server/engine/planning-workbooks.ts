import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ICellData, IWorkbookData } from '@univerjs/core';
import type { Knex } from 'knex';
import { AppError, type Actor } from '../contracts';
import {
  maxFormulaLength,
  maxWorkbookBytes,
  maxWorkbookCells,
  maxWorkbookColumns,
  maxWorkbookRows,
  maxWorkbookSheets,
  type WorkbookAction,
  type WorkbookInput,
} from '../workbook-contract';
import { readExcelWorkbook } from './planning-upload';
import { addressOf, coordinates, describeCell, sheetByName } from './planning-cells';

import {
  getRevision,
  getWorkbook,
  readSnapshot,
  recordRevision,
  workbookHistory,
  workbookRoot,
  workbookTable as table,
  type WorkbookRow as Row,
} from './planning-history';
import { addMonths, latestClosedMonth, monthsOf } from './planning-actuals';
import {
  actualInputs,
  checkMappingVersion,
  dispatchCycle,
  getMapping,
  isCycleAction,
  recordRoll,
  rollThrough,
  saveMapping,
  validateRoll,
} from './planning-cycle';
import { addRollForwardSheet, compareSummary, planSeries } from './planning-model';
import { addDriverSheets } from './planning-drivers';

type Sheet = IWorkbookData['sheets'][string];

function summary(row: Omit<Row, 'snapshot'>) {
  const { id, name, version, sourceFilename, baseId, baseVersion, updatedAt } = row;
  return { id, name, version, sourceFilename, baseId, baseVersion, updatedAt };
}

function invalid(message: string): never {
  throw new AppError(400, 'invalid_workbook', message);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== 'object')
    invalid('The workbook contains invalid sheet or cell data.');
  return value as Record<string, unknown>;
}

function checkSnapshotTree(value: unknown, depth = 0): void {
  if (depth > 32) invalid('The workbook contains unsupported nested data.');
  if (value !== null && typeof value === 'object') {
    for (const [key, field] of Object.entries(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key))
        invalid('The workbook contains an unsupported property.');
      checkSnapshotTree(field, depth + 1);
    }
  }
}

function validateSnapshot(value: unknown, id: string): IWorkbookData {
  checkSnapshotTree(value);
  const raw = object(value);
  const order = raw.sheetOrder;
  const sheets = object(raw.sheets);
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 160)
    invalid('Use a workbook name between 1 and 160 characters.');
  if (
    !Array.isArray(order) ||
    !order.length ||
    order.length > maxWorkbookSheets ||
    !order.every(
      (item) => typeof item === 'string' && /^[a-z0-9_-]{1,100}$/i.test(item),
    ) ||
    new Set(order).size !== order.length ||
    Object.keys(sheets).length !== order.length
  )
    invalid('The workbook must contain 1 to 24 distinct worksheets.');
  const names = new Set<string>();
  let count = 0;
  for (const key of order) {
    const sheet = object(sheets[key]);
    const name = sheet.name;
    if (
      sheet.id !== key ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 100 ||
      names.has(name.toLowerCase())
    )
      invalid('Use unique worksheet names between 1 and 100 characters.');
    names.add(name.toLowerCase());
    const rows = sheet.rowCount as number;
    const columns = sheet.columnCount as number;
    if (
      !Number.isInteger(rows) ||
      rows < 1 ||
      rows > maxWorkbookRows ||
      !Number.isInteger(columns) ||
      columns < 1 ||
      columns > maxWorkbookColumns
    )
      invalid('A worksheet can contain at most 2,000 rows and 200 columns.');
    for (const [row, cells] of Object.entries(object(sheet.cellData ?? {}))) {
      if (!/^(0|[1-9]\d*)$/.test(row) || Number(row) >= rows)
        invalid('A cell is outside the worksheet row range.');
      for (const [column, value] of Object.entries(object(cells))) {
        count += 1;
        if (count > maxWorkbookCells)
          invalid('A workbook can contain at most 30,000 populated cells.');
        if (!/^(0|[1-9]\d*)$/.test(column) || Number(column) >= columns)
          invalid('A cell is outside the worksheet column range.');
        const cell = object(value);
        if (
          cell.f !== undefined &&
          cell.f !== null &&
          (typeof cell.f !== 'string' ||
            !cell.f.startsWith('=') ||
            cell.f.length > maxFormulaLength)
        )
          invalid('Enter a cell formula beginning with =, up to 4,096 characters.');
        if (
          cell.v !== null &&
          cell.v !== undefined &&
          !['string', 'boolean', 'number'].includes(typeof cell.v)
        )
          invalid('A cell has an unsupported value.');
      }
    }
  }
  return {
    ...raw,
    id,
    name: raw.name.trim(),
    locale: 'enUS',
  } as unknown as IWorkbookData;
}

function serialize(snapshot: IWorkbookData) {
  const json = JSON.stringify(snapshot);
  if (Buffer.byteLength(json) > maxWorkbookBytes)
    invalid('The saved workbook exceeds 4 MB.');
  return json;
}
async function calculated(snapshot: IWorkbookData) {
  let hasFormulas = false;
  for (const sheet of Object.values(snapshot.sheets)) {
    for (const row of Object.values(sheet.cellData ?? {})) {
      for (const cell of Object.values(row) as Array<ICellData | null>) {
        if (!cell?.f) continue;
        hasFormulas = true;
        delete cell.v;
        delete cell.t;
      }
    }
  }
  if (!hasFormulas) return snapshot;
  return await new Promise<IWorkbookData>((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'planning-formula.cjs'), {
      workerData: snapshot,
      resourceLimits: { maxOldGenerationSizeMb: 154 },
    });
    const failure = () =>
      new AppError(
        400,
        'workbook_calculation_failed',
        'Books could not finish recalculating this workbook.',
      );
    const deadline = setTimeout(() => {
      void worker.terminate();
      reject(failure());
    }, 12000);
    worker.once('message', (result: { snapshot?: IWorkbookData }) => {
      clearTimeout(deadline);
      void worker.terminate();
      if (result.snapshot) resolve(result.snapshot);
      else reject(failure());
    });
    worker.once('error', () => {
      clearTimeout(deadline);
      reject(failure());
    });
    worker.once('exit', () => {
      clearTimeout(deadline);
      reject(failure());
    });
  });
}

function readCells(
  snapshot: IWorkbookData,
  input: WorkbookInput<'forecast.workbook.readCells'>,
) {
  const sheet = sheetByName(snapshot, input.sheet);
  const [first, last = first] = input.range.split(':');
  const start = coordinates(first);
  const end = coordinates(last);
  const rows = end.row - start.row + 1;
  const columns = end.column - start.column + 1;
  if (rows < 1 || columns < 1 || rows * columns > 2000)
    invalid('Read a contiguous range of up to 2,000 cells.');
  return {
    sheet: sheet.name,
    cells: Array.from({ length: rows }, (_, i) =>
      Array.from({ length: columns }, (_, j) => {
        const row = start.row + i;
        const column = start.column + j;
        return {
          cell: addressOf(row, column),
          ...describeCell(sheet.cellData?.[row]?.[column]),
        };
      }),
    ),
  };
}

function editCells(
  snapshot: IWorkbookData,
  input: WorkbookInput<'forecast.workbook.editCells'>,
) {
  for (const edit of input.cells) {
    const sheet = sheetByName(snapshot, edit.sheet);
    const { row, column } = coordinates(edit.cell);
    const rowData = ((sheet.cellData ??= {})[row] ??= {});
    const previous = rowData[column];
    const cell: ICellData = previous?.s ? { s: previous.s } : {};
    if ('formula' in edit) {
      cell.f = edit.formula;
    } else if (edit.value !== null) {
      cell.v = typeof edit.value === 'boolean' ? Number(edit.value) : edit.value;
      cell.t =
        typeof edit.value === 'string' ? 1 : typeof edit.value === 'number' ? 2 : 3;
    }
    if (Object.keys(cell).length) rowData[column] = cell;
    else delete rowData[column];
    if (!Object.keys(rowData).length) delete sheet.cellData[row];
    sheet.rowCount = Math.max(sheet.rowCount ?? 1, row + 1);
    sheet.columnCount = Math.max(sheet.columnCount ?? 1, column + 1);
  }
  return snapshot;
}

function* changes(before: Sheet | undefined, after: Sheet | undefined) {
  const a = before?.cellData ?? {};
  const b = after?.cellData ?? {};
  for (const row of [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .map(Number)
    .sort((x, y) => x - y)) {
    const from = a[row] ?? {};
    const to = b[row] ?? {};
    for (const column of [...new Set([...Object.keys(from), ...Object.keys(to)])]
      .map(Number)
      .sort((x, y) => x - y)) {
      const base = describeCell(from[column]);
      const scenario = describeCell(to[column]);
      if (base.value === scenario.value && base.formula === scenario.formula) continue;
      yield {
        sheet: after?.name ?? before?.name,
        cell: addressOf(row, column),
        base,
        scenario,
        delta:
          typeof base.value === 'number' && typeof scenario.value === 'number'
            ? scenario.value - base.value
            : null,
      };
    }
  }
}

function compare(
  base: Row,
  scenario: Row,
  input: Pick<WorkbookInput<'forecast.workbook.compare'>, 'limit' | 'offset'>,
) {
  const a = readSnapshot(base);
  const b = readSnapshot(scenario);
  const diff: Array<ReturnType<typeof changes> extends Generator<infer T> ? T : never> =
    [];
  let totalChanges = 0;
  for (const sheet of new Set([...a.sheetOrder, ...b.sheetOrder])) {
    for (const change of changes(a.sheets[sheet], b.sheets[sheet])) {
      if (totalChanges >= input.offset && diff.length < input.limit) diff.push(change);
      totalChanges += 1;
    }
  }
  const nextOffset = input.offset + diff.length;
  return {
    base: summary(base),
    scenario: summary(scenario),
    changes: diff,
    totalChanges,
    nextOffset: nextOffset < totalChanges ? nextOffset : null,
  };
}

export async function dispatchWorkbook(
  db: Knex,
  actor: Actor,
  action: WorkbookAction,
  payload: Record<string, unknown>,
) {
  if (action === 'forecast.workbook.list') {
    const { limit, offset } = payload as WorkbookInput<typeof action>;
    const rows = await db<Row>(table)
      .select(
        'id',
        'name',
        'version',
        'sourceFilename',
        'baseId',
        'baseVersion',
        'updatedAt',
      )
      .orderBy([
        { column: 'updatedAt', order: 'desc' },
        { column: 'id', order: 'asc' },
      ])
      .limit(limit + 1)
      .offset(offset);
    return {
      workbooks: rows.slice(0, limit).map(summary),
      nextOffset: rows.length > limit ? offset + limit : null,
    };
  }
  if (action === 'forecast.workbook.create' || action === 'forecast.workbook.import') {
    const id = randomUUID();
    const filename =
      action === 'forecast.workbook.import' ? (payload.filename as string) : null;
    const sheet = 'sheet-1';
    const input = filename
      ? await readExcelWorkbook(filename, payload.contentBase64 as string)
      : {
          name: payload.name as string,
          sheetOrder: [sheet],
          sheets: {
            [sheet]: {
              id: sheet,
              name: 'Plan',
              rowCount: 100,
              columnCount: 26,
              cellData: {},
            },
          },
        };
    const snapshot = await calculated(validateSnapshot(input, id));
    const row: Row = {
      id,
      name: snapshot.name,
      version: 1,
      sourceFilename: filename,
      baseId: null,
      baseVersion: null,
      snapshot: serialize(snapshot),
      updatedAt: new Date().toISOString(),
    };
    await db<Row>(table).insert(row);
    await recordRevision(db, row, filename ? 'Excel import' : 'Created', actor);
    return summary(row);
  }
  if (action === 'forecast.workbook.compare') {
    const input = payload as WorkbookInput<typeof action>;
    const [base, scenario] = await Promise.all([
      getWorkbook(db, input.baseId),
      getWorkbook(db, input.scenarioId),
    ]);
    return compare(base, scenario, input);
  }
  const row = await getWorkbook(db, payload.id as string);
  if (action === 'forecast.workbook.get') {
    return {
      ...summary(row),
      snapshot: payload.knownVersion === row.version ? null : readSnapshot(row),
    };
  }
  if (action === 'forecast.workbook.readCells') {
    return {
      ...summary(row),
      ...readCells(readSnapshot(row), payload as WorkbookInput<typeof action>),
    };
  }
  if (action === 'forecast.workbook.history') {
    const input = payload as WorkbookInput<typeof action>;
    return workbookHistory(db, row, input.limit, input.offset);
  }
  if (action === 'forecast.workbook.review') {
    const input = payload as WorkbookInput<typeof action>;
    const selected = await getRevision(db, row, input.version ?? row.version);
    const source =
      input.baseVersion || !row.baseId ? row : await getWorkbook(db, row.baseId);
    const version =
      input.baseVersion ??
      (source === row ? Math.max(1, selected.version - 1) : row.baseVersion!);
    const base = await getRevision(db, source, version);
    const result = compare(base, selected, input);
    const config = await getMapping(db, await workbookRoot(db, row));
    if (!config) return { ...result, impact: null };
    const months = monthsOf(config.mapping);
    const cutoff = await latestClosedMonth(db);
    const through =
      cutoff && cutoff >= addMonths(config.mapping.startMonth, -1) ? cutoff : null;
    const { actual, cashAtClose } = await actualInputs(db, config.mapping, through);
    const impact = (candidate: Row) => {
      const { rolling } = planSeries(
        readSnapshot(candidate),
        config.mapping,
        actual,
        through,
        cashAtClose,
      );
      return compareSummary(config.mapping.lines, rolling, months, through);
    };
    try {
      return { ...result, impact: { base: impact(base), scenario: impact(selected) } };
    } catch (error) {
      if (error instanceof AppError && error.status === 400)
        return { ...result, impact: null, impactUnavailable: error.message };
      throw error;
    }
  }
  if (isCycleAction(action) && !('expectedVersion' in payload))
    return dispatchCycle(db, actor, row, action, payload);
  if (row.version !== payload.expectedVersion)
    throw new AppError(
      409,
      'version_conflict',
      'The workbook has a newer saved version. Reload before saving.',
    );
  if (isCycleAction(action)) return dispatchCycle(db, actor, row, action, payload);
  if (
    action === 'forecast.workbook.copy' ||
    action === 'forecast.workbook.rollForward'
  ) {
    const id = randomUUID();
    const name = payload.name as string;
    let snapshot = { ...readSnapshot(row), id, name };
    let cutoff = await rollThrough(db, row.id);
    if (action === 'forecast.workbook.rollForward') {
      const input = payload as WorkbookInput<typeof action>;
      const config = await getMapping(db, await workbookRoot(db, row));
      checkMappingVersion(config, input.expectedConfigVersion);
      if (!config)
        throw new AppError(
          409,
          'planning_mapping_required',
          'Map monthly workbook rows before rolling.',
        );
      validateRoll(config.mapping, await latestClosedMonth(db), input.through);
      if (cutoff && input.through <= cutoff)
        throw new AppError(
          409,
          'already_rolled',
          'Select a later month than the one already rolled.',
        );
      cutoff = input.through;
      const { actual, cashAtClose } = await actualInputs(db, config.mapping, cutoff);
      addRollForwardSheet(snapshot, config.mapping, actual, cutoff, cashAtClose);
      snapshot = await calculated(validateSnapshot(snapshot, id));
    }
    const copy = {
      ...row,
      id,
      name,
      version: 1,
      baseId: row.id,
      baseVersion: row.version,
      snapshot: serialize(snapshot),
      updatedAt: new Date().toISOString(),
    };
    await recordRevision(db, row, 'Existing version');
    await db<Row>(table).insert(copy);
    await recordRevision(
      db,
      copy,
      action === 'forecast.workbook.copy' ? 'What-if copy' : 'Rolled forecast',
      actor,
    );
    await recordRoll(db, id, cutoff);
    return summary(copy);
  }
  let next: unknown;
  if (action === 'forecast.workbook.save') {
    try {
      next = JSON.parse(payload.snapshotJson as string);
    } catch {
      invalid('The workbook snapshot is not valid JSON.');
    }
  } else if (action === 'forecast.workbook.restore') {
    const input = payload as WorkbookInput<typeof action>;
    next = readSnapshot(await getRevision(db, row, input.version));
  } else if (action === 'forecast.workbook.addDrivers') {
    const input = payload as WorkbookInput<typeof action>;
    const snapshot = readSnapshot(row);
    const mapping = addDriverSheets(snapshot, input.startMonth, input.months);
    const root = await workbookRoot(db, row);
    if (root === row.id && !(await getMapping(db, root)))
      await saveMapping(db, root, snapshot, mapping, 0);
    next = snapshot;
  } else {
    next = editCells(
      readSnapshot(row),
      payload as WorkbookInput<'forecast.workbook.editCells'>,
    );
  }
  const snapshot = validateSnapshot(next, row.id);
  serialize(snapshot);
  const updated = {
    version: row.version + 1,
    name: snapshot.name,
    snapshot: serialize(await calculated(snapshot)),
    updatedAt: new Date().toISOString(),
  };
  await recordRevision(db, row, 'Existing version');
  await db<Row>(table).where({ id: row.id }).update(updated);
  const saved = { ...row, ...updated };
  const reason =
    action === 'forecast.workbook.restore'
      ? 'Restored version ' + payload.version
      : action === 'forecast.workbook.addDrivers'
        ? 'Added driver tables'
        : 'Saved edits';
  await recordRevision(db, saved, reason, actor);
  return summary(saved);
}
