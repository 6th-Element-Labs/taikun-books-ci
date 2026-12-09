import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import type { z } from 'zod';
import {
  AppError,
  type Action,
  type forecastDrivers,
  type payloads,
} from '../contracts';

type Drivers = z.output<typeof forecastDrivers>;
type Input<A extends Action> = z.output<(typeof payloads)[A]>;

const table = 'TBForecastScenario';
const maxCents = 10_000_000_000_000n;
const basisPoints = 10_000n;

type ScenarioRow = {
  id: string;
  name: string;
  startMonth: string;
  months: number;
  version: number;
  drivers: string;
  baseId: string | null;
  baseVersion: number | null;
  frozenForecast: string | null;
  frozenAt: string | null;
  updatedAt: string;
};

function scenarioSummary(row: Omit<ScenarioRow, 'drivers' | 'frozenForecast'>) {
  return {
    id: row.id,
    name: row.name,
    startMonth: row.startMonth,
    months: row.months,
    version: row.version,
    baseId: row.baseId,
    baseVersion: row.baseVersion,
    status: row.frozenAt ? 'frozen' : 'draft',
    frozenAt: row.frozenAt,
    updatedAt: row.updatedAt,
  };
}

function readDrivers(row: ScenarioRow): Drivers {
  return JSON.parse(row.drivers) as Drivers;
}

function addMonths(start: string, offset: number) {
  const year = Number(start.slice(0, 4));
  const month = Number(start.slice(5)) - 1 + offset;
  return (
    String(year + Math.floor(month / 12)) +
    '-' +
    String((month % 12) + 1).padStart(2, '0')
  );
}

function applyRate(amount: bigint, rate: bigint) {
  return (amount * rate + basisPoints / 2n) / basisPoints;
}

function toCents(amount: bigint) {
  if (amount > maxCents || amount < -maxCents)
    throw new AppError(
      400,
      'forecast_out_of_range',
      'The forecast exceeds the supported dollar range. Reduce the assumptions or shorten the plan.',
    );
  return Number(amount);
}

function calculateForecast(startMonth: string, months: number, inputs: Drivers) {
  const endMonth = addMonths(startMonth, months - 1);
  if (endMonth > '2099-12')
    throw new AppError(
      400,
      'invalid_forecast_horizon',
      'The forecast must end by December 2099.',
    );
  for (const hire of inputs.personnel) {
    if (hire.startMonth < startMonth || hire.startMonth > endMonth)
      throw new AppError(
        400,
        'hire_outside_forecast',
        'Personnel start months must be inside the forecast.',
      );
  }

  const revenueGrowth = basisPoints + BigInt(inputs.monthlyRevenueGrowthBps);
  const directCostRate = BigInt(inputs.costOfRevenueBps);
  const opex = BigInt(inputs.monthlyOperatingExpensesCents);
  const openingCash = BigInt(inputs.openingCashCents);
  let cash = openingCash;
  let lowestCash = cash;
  let revenue = BigInt(inputs.firstMonthRevenueCents);
  let totalRevenue = 0n;
  let totalOperatingProfit = 0n;
  const monthlyRevenue: bigint[] = [];
  const rows = Array.from({ length: months }, (_, offset) => {
    const month = addMonths(startMonth, offset);
    monthlyRevenue.push(revenue);
    const directCosts = applyRate(revenue, directCostRate);
    let payroll = 0n;
    let headcount = 0;
    for (const hire of inputs.personnel) {
      if (hire.startMonth > month) continue;
      headcount += hire.headcount;
      payroll += BigInt(hire.headcount) * BigInt(hire.monthlyCostPerPersonCents);
    }
    const grossProfit = revenue - directCosts;
    const operatingProfit = grossProfit - payroll - opex;
    const receipts = monthlyRevenue[offset - inputs.collectionLagMonths] ?? 0n;
    const netCash = receipts - directCosts - payroll - opex;
    cash += netCash;
    if (cash < lowestCash) lowestCash = cash;
    totalRevenue += revenue;
    totalOperatingProfit += operatingProfit;
    const result = {
      month,
      headcount,
      revenueCents: toCents(revenue),
      directCostCents: toCents(directCosts),
      grossProfitCents: toCents(grossProfit),
      payrollCents: toCents(payroll),
      operatingExpensesCents: toCents(opex),
      operatingProfitCents: toCents(operatingProfit),
      receiptsCents: toCents(receipts),
      netCashCents: toCents(netCash),
      closingCashCents: toCents(cash),
    };
    revenue = applyRate(revenue, revenueGrowth);
    return result;
  });
  return {
    modelVersion: 1,
    currency: 'USD' as const,
    rows,
    summary: {
      revenueCents: toCents(totalRevenue),
      operatingProfitCents: toCents(totalOperatingProfit),
      closingCashCents: toCents(cash),
      peakFundingNeedCents: toCents(lowestCash < 0n ? -lowestCash : 0n),
      firstCashDeficitMonth:
        rows.find((row) => row.closingCashCents < 0)?.month ?? null,
    },
  };
}

async function loadScenario(db: Knex, id: string): Promise<ScenarioRow> {
  const scenario = await db<ScenarioRow>(table).where({ id }).first();
  if (!scenario)
    throw new AppError(404, 'scenario_not_found', 'Planning scenario not found.');
  return scenario;
}

function runScenario(row: ScenarioRow) {
  const drivers = readDrivers(row);
  const forecast: ReturnType<typeof calculateForecast> = row.frozenForecast
    ? JSON.parse(row.frozenForecast)
    : calculateForecast(row.startMonth, row.months, drivers);
  return { scenario: { ...scenarioSummary(row), drivers }, ...forecast };
}

function summaryDifference(
  base: ReturnType<typeof calculateForecast>['summary'],
  alternate: ReturnType<typeof calculateForecast>['summary'],
) {
  return {
    revenueCents: alternate.revenueCents - base.revenueCents,
    operatingProfitCents: alternate.operatingProfitCents - base.operatingProfitCents,
    closingCashCents: alternate.closingCashCents - base.closingCashCents,
    peakFundingNeedCents: alternate.peakFundingNeedCents - base.peakFundingNeedCents,
  };
}

export async function dispatchForecast(
  db: Knex,
  action: Action,
  payload: Record<string, unknown>,
) {
  if (action === 'forecast.scenario.list') {
    const { limit, offset } = payload as Input<typeof action>;
    const rows = await db<ScenarioRow>(table)
      .select(
        'id',
        'name',
        'startMonth',
        'months',
        'version',
        'baseId',
        'baseVersion',
        'frozenAt',
        'updatedAt',
      )
      .orderBy([
        { column: 'updatedAt', order: 'desc' },
        { column: 'id', order: 'asc' },
      ])
      .limit(limit + 1)
      .offset(offset);
    const nextOffset = rows.length > limit ? offset + limit : null;
    return { scenarios: rows.slice(0, limit).map(scenarioSummary), nextOffset };
  }
  if (action === 'forecast.scenario.create') {
    const { name, startMonth, months, drivers } = payload as Input<typeof action>;
    calculateForecast(startMonth, months, drivers);
    const row: ScenarioRow = {
      id: randomUUID(),
      name,
      startMonth,
      months,
      drivers: JSON.stringify(drivers),
      version: 1,
      baseId: null,
      baseVersion: null,
      frozenForecast: null,
      frozenAt: null,
      updatedAt: new Date().toISOString(),
    };
    await db<ScenarioRow>(table).insert(row);
    return scenarioSummary(row);
  }
  if (action === 'forecast.compare') {
    const { baseId, scenarioId } = payload as Input<typeof action>;
    const base = await loadScenario(db, baseId);
    const alternate = await loadScenario(db, scenarioId);
    if (base.startMonth !== alternate.startMonth || base.months !== alternate.months)
      throw new AppError(
        400,
        'forecast_period_mismatch',
        'Compare scenarios covering the same months.',
      );
    const baseline = runScenario(base);
    const scenario = runScenario(alternate);
    const monthlyDelta = baseline.rows.map((month, index) => ({
      month: month.month,
      closingCashCents: scenario.rows[index].closingCashCents - month.closingCashCents,
    }));
    return {
      baseline,
      scenario,
      delta: summaryDifference(baseline.summary, scenario.summary),
      monthlyDelta,
    };
  }

  const row = await loadScenario(db, payload.id as string);
  if (action === 'forecast.scenario.get')
    return { ...scenarioSummary(row), drivers: readDrivers(row) };
  if (action === 'forecast.run') return runScenario(row);
  if (row.version !== payload.expectedVersion)
    throw new AppError(
      409,
      'version_conflict',
      'The scenario changed. Reload it before applying your change.',
    );

  const now = new Date().toISOString();
  if (action === 'forecast.scenario.copy') {
    const { name } = payload as Input<typeof action>;
    const copy: ScenarioRow = {
      ...row,
      id: randomUUID(),
      name,
      version: 1,
      baseId: row.id,
      baseVersion: row.version,
      frozenForecast: null,
      frozenAt: null,
      updatedAt: now,
    };
    calculateForecast(copy.startMonth, copy.months, readDrivers(copy));
    await db<ScenarioRow>(table).insert(copy);
    return scenarioSummary(copy);
  }
  if (row.frozenAt)
    throw new AppError(
      409,
      'forecast_frozen',
      'This plan is frozen. Copy it to make changes.',
    );
  const revision = { version: row.version + 1, updatedAt: now };
  if (action === 'forecast.scenario.update') {
    const { name, drivers } = payload as Input<typeof action>;
    calculateForecast(row.startMonth, row.months, drivers);
    const changes = { ...revision, name, drivers: JSON.stringify(drivers) };
    await db<ScenarioRow>(table).where({ id: row.id }).update(changes);
    return scenarioSummary({ ...row, ...changes });
  }
  if (action === 'forecast.scenario.freeze') {
    const forecast = calculateForecast(row.startMonth, row.months, readDrivers(row));
    const changes = {
      ...revision,
      frozenAt: now,
      frozenForecast: JSON.stringify(forecast),
    };
    await db<ScenarioRow>(table).where({ id: row.id }).update(changes);
    return scenarioSummary({ ...row, ...changes });
  }
  throw new AppError(404, 'action_unknown', 'Unknown forecast operation');
}
