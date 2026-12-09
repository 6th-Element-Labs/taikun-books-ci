import type { IWorkbookData } from '@univerjs/core';
import type { Knex } from 'knex';
import { DateTime } from 'luxon';
import { AppError, type Actor } from '../contracts';
import type { PlanningMapping, WorkbookInput } from '../workbook-contract';
import {
  addMonths,
  checkAccounts,
  latestClosedMonth,
  ledgerDetail,
  ledgerSeries,
  monthsOf,
  postingAccounts,
  type MappingRecord,
} from './planning-actuals';
import {
  assertCompleteProjection,
  compareSummary,
  planSeries,
  projection,
  varianceRow,
  type Projection,
  type Series,
} from './planning-model';
import {
  readSnapshot,
  recordRevision,
  workbookRoot,
  type WorkbookRow,
} from './planning-history';
import { boardPdf, excelModel, type BoardVariance } from './planning-exports';

const mappings = 'TBPlanningMapping';
const approvals = 'TBPlanningApproval';
const explanations = 'TBPlanningExplanation';
const rolls = 'TBPlanningRoll';

type Approval = {
  sequence: number;
  id: string;
  version: number;
  name: string;
  kind: 'budget' | 'forecast';
  effectiveMonth: string;
  projection: string;
  actor: string;
  created: string;
};
type Explanation = {
  line: string;
  explanation: string;
  version: number;
  actor: string;
  created: string;
};

export async function getMapping(db: Knex, root: string) {
  const row = await db<{ version: number; mapping: string }>(mappings)
    .where({ id: root })
    .first();
  return row
    ? { version: row.version, mapping: JSON.parse(row.mapping) as PlanningMapping }
    : null;
}

function ensureMapping(record: MappingRecord | null) {
  if (!record)
    throw new AppError(
      409,
      'planning_mapping_required',
      'Set up the workbook’s monthly line mapping first.',
    );
  return record;
}

export function checkMappingVersion(record: MappingRecord | null, version: number) {
  if ((record?.version ?? 0) !== version)
    throw new AppError(
      409,
      'mapping_changed',
      'The planning mapping changed. Reload and try again.',
    );
}

export async function saveMapping(
  db: Knex,
  root: string,
  snapshot: IWorkbookData,
  mapping: PlanningMapping,
  expectedVersion: number,
) {
  const existing = await getMapping(db, root);
  checkMappingVersion(existing, expectedVersion);
  await checkAccounts(db, mapping);
  projection(snapshot, mapping);
  const version = expectedVersion + 1;
  await db(mappings)
    .insert({ id: root, version, mapping: JSON.stringify(mapping) })
    .onConflict('id')
    .merge();
  return { version, mapping };
}

async function listApprovals(db: Knex, root: string, month?: string) {
  return Promise.all(
    (['budget', 'forecast'] as const).map(async (kind) => {
      const query = db<Approval>(approvals + ' as a')
        .select('a.*', 'r.name')
        .join('TBPlanningRevision as r', function () {
          this.on('r.id', '=', 'a.id').andOn('r.version', '=', 'a.version');
        })
        .where('a.root', root)
        .where('a.kind', kind);
      if (month) query.where('a.effectiveMonth', '<=', month);
      return await query
        .orderBy('a.effectiveMonth', 'desc')
        .orderBy('a.sequence', 'desc')
        .first();
    }),
  );
}

function reference(row: Approval | undefined) {
  if (!row) return null;
  const { id, name, version, kind, effectiveMonth, actor, created } = row;
  return { id, name, version, kind, effectiveMonth, actor, created };
}

export async function rollThrough(db: Knex, id: string) {
  const row = await db<{ through: string }>(rolls).where({ id }).first();
  return row?.through ?? null;
}

export async function recordRoll(db: Knex, id: string, through: string | null) {
  if (through) await db(rolls).insert({ id, through });
}

function closedForModel(mapping: PlanningMapping, closed: string | null) {
  return closed && closed >= addMonths(mapping.startMonth, -1)
    ? [closed, addMonths(mapping.startMonth, mapping.months - 1)].sort()[0]
    : null;
}

export async function actualInputs(
  db: Knex,
  mapping: PlanningMapping,
  through: string | null,
) {
  const months = monthsOf(mapping);
  const actual: Series = {};
  let cashAtClose: number | null = null;
  for (const line of mapping.lines) {
    actual[line.key] = await ledgerSeries(db, line, months, through);
    if (line.metric === 'cash' && through) {
      cashAtClose = months.includes(through)
        ? actual[line.key][months.indexOf(through)]
        : (await ledgerSeries(db, line, [through], through))[0];
    }
  }
  return { actual, cashAtClose };
}

function validateMonth(mapping: PlanningMapping, month: string) {
  if (!monthsOf(mapping).includes(month))
    throw new AppError(
      400,
      'outside_plan',
      'Select a month within the plan’s monthly range.',
    );
}

export function validateRoll(
  mapping: PlanningMapping,
  closed: string | null,
  through: string,
) {
  if (!closed || through > closed)
    throw new AppError(
      409,
      'month_open',
      'Close the selected month before rolling the forecast.',
    );
  if (
    through < addMonths(mapping.startMonth, -1) ||
    through >= addMonths(mapping.startMonth, mapping.months - 1)
  )
    throw new AppError(
      400,
      'outside_plan',
      'Select a closed month with at least one forecast month after it.',
    );
}

async function monthlyVariance(
  db: Knex,
  root: string,
  mapping: PlanningMapping,
  month: string,
  closed: string | null,
) {
  validateMonth(mapping, month);
  const [budget, forecast] = await listApprovals(db, root, month);
  const values = (row: Approval | undefined): Projection =>
    row ? JSON.parse(row.projection) : {};
  const budgetValues = values(budget);
  const forecastValues = values(forecast);
  const notes = await db<Explanation>(explanations).where({ root, month });
  const byLine = new Map(notes.map((note) => [note.line, note]));
  const rows = [];
  for (const line of mapping.lines) {
    const [actual] = await ledgerSeries(db, line, [month], closed);
    rows.push({
      line: line.key,
      label: line.label,
      section: line.section,
      ...varianceRow(
        actual,
        budgetValues[line.key]?.[month] ?? null,
        forecastValues[line.key]?.[month] ?? null,
      ),
      explanation: byLine.get(line.key) ?? null,
    });
  }
  return {
    month,
    closed: !!closed && month <= closed,
    budget: reference(budget),
    forecast: reference(forecast),
    rows,
  };
}

async function approve(
  db: Knex,
  actor: Actor,
  row: WorkbookRow,
  root: string,
  mapping: PlanningMapping,
  kind: Approval['kind'],
  closed: string | null,
) {
  if (actor.kind !== 'human')
    throw new AppError(
      403,
      'human_approval_required',
      'A human administrator must approve the plan.',
    );
  const snapshot = readSnapshot(row);
  const raw = projection(snapshot, mapping);
  assertCompleteProjection(raw);
  let effectiveMonth = mapping.startMonth;
  let values = raw;
  if (kind === 'budget') {
    if (await db(approvals).where({ root, kind }).first())
      throw new AppError(
        409,
        'budget_already_approved',
        'This model already has an approved budget.',
      );
  } else {
    if (closed && closed >= effectiveMonth) effectiveMonth = addMonths(closed, 1);
    if (!monthsOf(mapping).includes(effectiveMonth))
      throw new AppError(
        409,
        'no_open_forecast',
        'Extend the model to an open month before approving.',
      );
    const through = closedForModel(mapping, closed);
    if (through) {
      const { actual, cashAtClose } = await actualInputs(db, mapping, through);
      const { rolling } = planSeries(snapshot, mapping, actual, through, cashAtClose);
      values = Object.fromEntries(
        mapping.lines.map(({ key }) => [
          key,
          Object.fromEntries(
            monthsOf(mapping).map((month, i) => [month, rolling[key][i]]),
          ),
        ]),
      );
    }
  }
  const created = new Date().toISOString();
  await recordRevision(db, row, 'Existing version');
  await db(approvals).insert({
    root,
    id: row.id,
    version: row.version,
    kind,
    effectiveMonth,
    actor: actor.id,
    created,
    projection: JSON.stringify(values),
  });
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    kind,
    effectiveMonth,
    created,
    actor: actor.id,
  };
}

async function statementReport(
  db: Knex,
  row: WorkbookRow,
  root: string,
  mapping: PlanningMapping,
  interval: WorkbookInput<'forecast.workbook.report'>['interval'],
  closed: string | null,
  timeZone = 'UTC',
) {
  const created = DateTime.now().setZone(timeZone).toISODate();
  if (!created)
    throw new AppError(
      400,
      'invalid_time_zone',
      'Use a valid time zone for the report date.',
    );
  const recordedCutoff = await rollThrough(db, row.id);
  const through = closedForModel(
    mapping,
    recordedCutoff && closed ? [recordedCutoff, closed].sort()[0] : closed,
  );
  const months = monthsOf(mapping);
  const { actual, cashAtClose } = await actualInputs(db, mapping, through);
  const { rolling, cashAdjustment } = planSeries(
    readSnapshot(row),
    mapping,
    actual,
    through,
    cashAtClose,
  );
  const buckets = new Map<string, number[]>();
  months.forEach((month, i) => {
    const [year, number] = month.split('-');
    const period =
      interval === 'month'
        ? month
        : interval === 'year'
          ? year
          : year + ' Q' + Math.ceil(Number(number) / 3);
    if (!buckets.has(period)) buckets.set(period, []);
    buckets.get(period)!.push(i);
  });
  const rows = mapping.lines.map((line) => ({
    line: line.key,
    label: line.label,
    section: line.section,
    forecastOnly: line.accounts.length === 0,
    values: [...buckets.values()].map((indexes) => {
      const values = indexes.map((i) => rolling[line.key][i]);
      if (line.basis === 'closing') return values.at(-1) ?? null;
      if (values.some((amount) => amount === null)) return null;
      return (
        Math.round(
          values.reduce<number>((sum, amount) => sum + (amount ?? 0), 0) * 100,
        ) / 100
      );
    }),
  }));
  const latest = months.filter((month) => through && month <= through).at(-1);
  const variances: BoardVariance[] = [];
  if (latest) {
    const view = await monthlyVariance(db, root, mapping, latest, closed);
    for (const item of view.rows) {
      const baseline = item.forecast ?? item.budget;
      const difference =
        item.forecast !== null ? item.vsForecast.amount : item.vsBudget.amount;
      if (
        item.actual !== null &&
        baseline !== null &&
        difference !== null &&
        difference !== 0
      ) {
        variances.push({
          month: latest,
          label: item.label,
          actual: item.actual,
          forecastOrBudget: baseline,
          difference,
          reference: item.forecast !== null ? 'Forecast' : 'Budget',
          explanation: item.explanation?.explanation ?? null,
        });
      }
    }
    variances.sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference));
  }
  const board = {
    name: row.name,
    version: row.version,
    through,
    created,
    metrics: compareSummary(mapping.lines, rolling, months, through),
    variances: variances.slice(0, 5),
  };
  const revenue = mapping.lines.find((line) => line.metric === 'revenue');
  const directCosts = mapping.lines.find((line) => line.metric === 'directCosts');
  const revenueValues = rows.find((line) => line.line === revenue?.key)?.values;
  const costValues = rows.find((line) => line.line === directCosts?.key)?.values;
  const margin =
    revenueValues && costValues
      ? revenueValues.map((value, i) =>
          value && costValues[i] !== null ? (value - costValues[i]!) / value : null,
        )
      : null;
  return { periods: [...buckets.keys()], rows, board, margin, cashAdjustment };
}

type CycleAction =
  | 'forecast.workbook.planning'
  | 'forecast.workbook.variance'
  | 'forecast.workbook.transactions'
  | 'forecast.workbook.explain'
  | 'forecast.workbook.approve'
  | 'forecast.workbook.mapActuals'
  | 'forecast.workbook.report'
  | 'forecast.workbook.export';
export function isCycleAction(action: string): action is CycleAction {
  return [
    'planning',
    'variance',
    'transactions',
    'explain',
    'approve',
    'mapActuals',
    'report',
    'export',
  ].some((name) => action === 'forecast.workbook.' + name);
}

export async function dispatchCycle(
  db: Knex,
  actor: Actor,
  row: WorkbookRow,
  action: CycleAction,
  payload: Record<string, unknown>,
) {
  const root = await workbookRoot(db, row);
  const config = await getMapping(db, root);
  const closed = await latestClosedMonth(db);
  const snapshot = readSnapshot(row);
  if (action === 'forecast.workbook.planning') {
    const [budget, forecast] = await listApprovals(db, root);
    return {
      id: row.id,
      name: row.name,
      version: row.version,
      root,
      config,
      closedThrough: closed,
      rolledThrough: await rollThrough(db, row.id),
      budget: reference(budget),
      forecast: reference(forecast),
      sheets: snapshot.sheetOrder.map((id) => ({ id, name: snapshot.sheets[id].name })),
      accounts: await postingAccounts(db),
    };
  }
  if (action === 'forecast.workbook.export' && payload.format === 'xlsx') {
    const file = await excelModel(snapshot);
    return {
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: row.name + '.xlsx',
      contentBase64: file.toString('base64'),
    };
  }
  if (action === 'forecast.workbook.mapActuals') {
    const input = payload as WorkbookInput<typeof action>;
    return saveMapping(db, root, snapshot, input.mapping, input.expectedConfigVersion);
  }
  const { mapping, version } = ensureMapping(config);
  if (action === 'forecast.workbook.variance') {
    const input = payload as WorkbookInput<typeof action>;
    const result = await monthlyVariance(db, root, mapping, input.month, closed);
    return { ...result, configVersion: version, version: row.version };
  }
  if (
    action === 'forecast.workbook.transactions' ||
    action === 'forecast.workbook.explain'
  ) {
    const input = payload as WorkbookInput<typeof action>;
    validateMonth(mapping, input.month);
    if (!closed || input.month > closed)
      throw new AppError(409, 'month_open', 'This month is still open.');
    const line = mapping.lines.find((line) => line.key === input.line);
    if (!line || !line.accounts.length)
      throw new AppError(
        400,
        'line_unmapped',
        'Map the line to posting accounts first.',
      );
    if ('explanation' in input) {
      checkMappingVersion(config, input.expectedConfigVersion);
      const key = { root, line: line.key, month: input.month };
      const previous = await db<Explanation>(explanations).where(key).first();
      if ((previous?.version ?? 0) !== input.expectedExplanationVersion)
        throw new AppError(
          409,
          'explanation_changed',
          'This explanation changed. Reload before saving.',
        );
      const saved = {
        ...key,
        explanation: input.explanation,
        version: input.expectedExplanationVersion + 1,
        actor: actor.id,
        created: new Date().toISOString(),
      };
      await db(explanations)
        .insert(saved)
        .onConflict(['root', 'month', 'line'])
        .merge();
      return saved;
    }
    checkMappingVersion(config, input.configVersion);
    const [total] = await ledgerSeries(db, line, [input.month], closed);
    return {
      line: line.label,
      month: input.month,
      basis: line.basis,
      total,
      ...(await ledgerDetail(db, line, input.month, input.limit, input.offset)),
    };
  }
  if (action === 'forecast.workbook.approve') {
    const input = payload as WorkbookInput<typeof action>;
    checkMappingVersion(config, input.expectedConfigVersion);
    return approve(db, actor, row, root, mapping, input.kind, closed);
  }
  if (action === 'forecast.workbook.report')
    return statementReport(
      db,
      row,
      root,
      mapping,
      payload.interval as WorkbookInput<typeof action>['interval'],
      closed,
      payload.timeZone as string | undefined,
    );
  const { board } = await statementReport(
    db,
    row,
    root,
    mapping,
    'month',
    closed,
    payload.timeZone as string | undefined,
  );
  return {
    mimeType: 'application/pdf',
    filename: row.name + ' board ' + board.created + '.pdf',
    contentBase64: (await boardPdf(board)).toString('base64'),
  };
}
