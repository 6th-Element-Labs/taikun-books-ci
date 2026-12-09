import type { ICellData, IWorkbookData } from '@univerjs/core';
import { AppError } from '../contracts';
import {
  maxWorkbookColumns,
  type PlanningLine,
  type PlanningMapping,
} from '../workbook-contract';
import { addMonths, monthsOf, variance } from './planning-actuals';
import { addressOf, coordinates, describeCell, sheetByName } from './planning-cells';

export type Projection = Record<string, Record<string, number | null>>;
export type Series = Record<string, Array<number | null>>;

export const rollSheet = 'books-roll-forward';

function availableCell(cell: ICellData | null | undefined) {
  const value = describeCell(cell).value;
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.round(value * 100) / 100
    : null;
}

function mappedRow(snapshot: IWorkbookData, line: PlanningLine, months: number) {
  const sheet = sheetByName(snapshot, line.sheet);
  const { row, column } = coordinates(line.firstCell);
  if (
    sheet.id === rollSheet ||
    column + months > maxWorkbookColumns ||
    row >= (sheet.rowCount ?? 0) ||
    column + months > (sheet.columnCount ?? 0)
  )
    throw new AppError(
      400,
      'invalid_projection_range',
      'Map a monthly range inside a source worksheet.',
    );
  return { sheet, row, column };
}

export function projection(
  snapshot: IWorkbookData,
  mapping: PlanningMapping,
): Projection {
  const months = monthsOf(mapping);
  return Object.fromEntries(
    mapping.lines.map((line) => {
      const { sheet, row, column } = mappedRow(snapshot, line, mapping.months);
      return [
        line.key,
        Object.fromEntries(
          months.map((month, i) => [
            month,
            availableCell(sheet.cellData?.[row]?.[column + i]),
          ]),
        ),
      ];
    }),
  );
}

export function assertCompleteProjection(values: Projection) {
  const missing = Object.entries(values).find(([, amounts]) =>
    Object.values(amounts).some((amount) => amount === null),
  );
  if (missing)
    throw new AppError(
      400,
      'incomplete_projection',
      'Fill in numeric values or working formulas for each mapped month in ' +
        missing[0] +
        '.',
    );
}

function sourceAddress(snapshot: IWorkbookData, line: PlanningLine, index: number) {
  const sheet = sheetByName(snapshot, line.sheet);
  const { row, column } = coordinates(line.firstCell);
  return quoteSheet(sheet.name) + '!' + addressOf(row, column + index);
}

function quoteSheet(name: string) {
  return "'" + name.replaceAll("'", "''") + "'";
}

function anchorAddress(
  snapshot: IWorkbookData,
  line: PlanningLine,
  months: string[],
  through: string,
) {
  const index = months.indexOf(through);
  if (index >= 0) return sourceAddress(snapshot, line, index);
  return line.openingCell
    ? quoteSheet(sheetByName(snapshot, line.sheet).name) + '!' + line.openingCell
    : null;
}

function anchorValue(
  snapshot: IWorkbookData,
  line: PlanningLine,
  months: string[],
  through: string,
) {
  const index = months.indexOf(through);
  const { sheet, row, column } = mappedRow(snapshot, line, months.length);
  if (index >= 0) return availableCell(sheet.cellData?.[row]?.[column + index]);
  if (!line.openingCell) return null;
  const opening = coordinates(line.openingCell);
  return availableCell(sheet.cellData?.[opening.row]?.[opening.column]);
}

export function planSeries(
  snapshot: IWorkbookData,
  mapping: PlanningMapping,
  actual: Series,
  through: string | null,
  openingCash: number | null,
): { plan: Projection; rolling: Series; cashAdjustment: number | null } {
  const plan = projection(snapshot, mapping);
  const months = monthsOf(mapping);
  const cashLine = mapping.lines.find((line) => line.metric === 'cash');
  const anchor =
    cashLine && through ? anchorValue(snapshot, cashLine, months, through) : null;
  const cashAdjustment =
    anchor === null || openingCash === null ? null : openingCash - anchor;
  const rolling = Object.fromEntries(
    mapping.lines.map((line) => [
      line.key,
      months.map((month, i) => {
        if (through && month <= through && line.accounts.length)
          return actual[line.key][i];
        const value = plan[line.key][month];
        return value === null
          ? null
          : Math.round(
              (value +
                (line.metric === 'cash' && cashAdjustment !== null
                  ? cashAdjustment
                  : 0)) *
                100,
            ) / 100;
      }),
    ]),
  );
  return { plan, rolling, cashAdjustment };
}

type CellValue = number | string | { f: string } | null;
export function addPlanSheet(
  snapshot: IWorkbookData,
  id: string,
  name: string,
  rows: CellValue[][],
) {
  if (
    Object.values(snapshot.sheets).some(
      (sheet) => sheet.id !== id && sheet.name.toLowerCase() === name.toLowerCase(),
    )
  )
    throw new AppError(
      409,
      'planning_sheet_exists',
      'Rename the existing ' + name + ' worksheet first.',
    );
  if (!snapshot.sheets[id]) snapshot.sheetOrder.push(id);
  snapshot.sheets[id] = {
    id,
    name,
    rowCount: Math.max(100, rows.length),
    columnCount: Math.max(26, ...rows.map((row) => row.length)),
    cellData: Object.fromEntries(
      rows.map((row, i) => [
        i,
        Object.fromEntries(
          row.flatMap((value, j) => {
            const cell =
              typeof value === 'object'
                ? value
                : { v: value, t: typeof value === 'number' ? 2 : 1 };
            return cell ? [[j, cell]] : [];
          }),
        ),
      ]),
    ),
  };
}

export function addRollForwardSheet(
  snapshot: IWorkbookData,
  mapping: PlanningMapping,
  actual: Series,
  through: string,
  openingCash: number | null,
) {
  const months = monthsOf(mapping);
  const values = planSeries(snapshot, mapping, actual, through, openingCash);
  assertCompleteProjection(values.plan);
  const cash = mapping.lines.find((line) => line.metric === 'cash');
  if (cash && cash.accounts.length && values.cashAdjustment === null)
    throw new AppError(
      400,
      'missing_cash_anchor',
      'Map the forecast opening cash cell and check the closed cash balance before rolling.',
    );
  addPlanSheet(snapshot, rollSheet, 'Books Roll-forward', [
    ['Closed through', through, 'Actual cash at close', openingCash],
    ['Line', ...months],
    ['Basis', ...months.map((month) => (month <= through ? 'Closed' : 'Forecast'))],
    ...mapping.lines.map((line) => [
      line.label,
      ...months.map((month, i) => {
        if (month <= through) return actual[line.key][i];
        const address = sourceAddress(snapshot, line, i);
        const anchor =
          line.metric === 'cash' && openingCash !== null
            ? anchorAddress(snapshot, line, months, through)
            : null;
        return { f: '=' + address + (anchor ? '+$D$1-' + anchor : '') };
      }),
    ]),
  ]);
}

export function compareSummary(
  lines: PlanningLine[],
  series: Series,
  months: string[],
  after: string | null,
) {
  const revenue = lines.find((line) => line.metric === 'revenue');
  const directCosts = lines.find((line) => line.metric === 'directCosts');
  const cash = lines.find((line) => line.metric === 'cash');
  const indexes = months.flatMap((month, i) => (!after || month > after ? [i] : []));
  const sum = (line: PlanningLine | undefined) => {
    if (!line || !indexes.length) return null;
    const values = indexes.map((i) => series[line.key][i]);
    return values.some((value) => value === null)
      ? null
      : Math.round(
          values.reduce<number>((total, value) => total + (value ?? 0), 0) * 100,
        ) / 100;
  };
  const totalRevenue = sum(revenue);
  const costs = sum(directCosts);
  const markers = cash
    ? indexes.flatMap((i) => {
        const amount = series[cash.key][i];
        return amount === null ? [] : [{ month: months[i], amount }];
      })
    : [];
  const completeCash = markers.length === indexes.length ? markers : [];
  const lowestCash = completeCash.reduce<(typeof markers)[number] | null>(
    (min, point) => (!min || point.amount < min.amount ? point : min),
    null,
  );
  const firstNegative = completeCash.find((point) => point.amount < 0) ?? null;
  return {
    revenue: totalRevenue,
    grossMargin:
      totalRevenue && costs !== null ? (totalRevenue - costs) / totalRevenue : null,
    closingCash: completeCash.at(-1)?.amount ?? null,
    lowestCash,
    firstNegativeCashMonth: firstNegative?.month ?? null,
    monthsBeforeNegativeCash: firstNegative
      ? completeCash.indexOf(firstNegative)
      : null,
  };
}

export function varianceRow(
  actual: number | null,
  budget: number | null,
  forecast: number | null,
) {
  return {
    actual,
    budget,
    forecast,
    vsBudget: variance(actual, budget),
    vsForecast: variance(actual, forecast),
  };
}
