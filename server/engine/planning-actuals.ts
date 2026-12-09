import type { Knex } from 'knex';
import { AppError } from '../contracts';
import type { PlanningLine, PlanningMapping } from '../workbook-contract';

export type MappingRecord = { version: number; mapping: PlanningMapping };
type LedgerAccount = { name: string; rootType: string; accountType: string | null };
type Posting = {
  name: string;
  date: string;
  account: string;
  party: string | null;
  referenceType: string | null;
  referenceName: string | null;
  debit: string | null;
  credit: string | null;
  cents: number;
};

export function addMonths(month: string, count: number) {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number - 1 + count, 1)).toISOString().slice(0, 7);
}

export function monthsOf(mapping: PlanningMapping) {
  return Array.from({ length: mapping.months }, (_, i) =>
    addMonths(mapping.startMonth, i),
  );
}

export async function latestClosedMonth(db: Knex) {
  const lock = await db<{ through: string }>('TBPeriodLock')
    .orderBy('through', 'desc')
    .first();
  if (!lock) return null;
  const month = lock.through.slice(0, 7);
  const monthEnd = new Date(Date.parse(addMonths(month, 1) + '-01') - 1)
    .toISOString()
    .slice(0, 10);
  return lock.through === monthEnd ? month : addMonths(month, -1);
}

export async function postingAccounts(db: Knex) {
  return db<LedgerAccount>('Account')
    .select('name', 'rootType', 'accountType')
    .where('isGroup', 0)
    .orderBy('name');
}

export async function checkAccounts(db: Knex, mapping: PlanningMapping) {
  const accounts = new Map((await postingAccounts(db)).map((row) => [row.name, row]));
  const keys = new Set<string>();
  const metrics = new Set<string>();
  for (const line of mapping.lines) {
    if (keys.has(line.key) || (line.metric && metrics.has(line.metric)))
      throw new AppError(
        400,
        'duplicate_plan_line',
        'Use unique line IDs and summary metrics.',
      );
    keys.add(line.key);
    if (line.metric) metrics.add(line.metric);
    if (
      new Set(line.accounts).size !== line.accounts.length ||
      line.accounts.some((a) => !accounts.has(a))
    )
      throw new AppError(
        400,
        'invalid_posting_account',
        'Select distinct posting accounts for each line.',
      );
    if (line.metric === 'cash' && (line.basis !== 'closing' || line.normal !== 'debit'))
      throw new AppError(
        400,
        'invalid_cash_mapping',
        'Closing cash uses debit-normal period-end balances.',
      );
    if ((line.section === 'balance') !== (line.basis === 'closing'))
      throw new AppError(
        400,
        'invalid_line_basis',
        'Balance sheet rows use closing balances. Other statements use monthly movements.',
      );
  }
}

function amountSql(line: PlanningLine) {
  const debit = 'CAST(ROUND(ABS(CAST(COALESCE(debit, 0) AS REAL)) * 100) AS INTEGER)';
  const credit = 'CAST(ROUND(ABS(CAST(COALESCE(credit, 0) AS REAL)) * 100) AS INTEGER)';
  return line.normal === 'credit' ? credit + ' - ' + debit : debit + ' - ' + credit;
}

function ledger(db: Knex, line: PlanningLine, through: string, start?: string) {
  const query = db<Posting>('AccountingLedgerEntry')
    .whereIn('account', line.accounts)
    .where('reverted', 0)
    .where('date', '<', addMonths(through, 1) + '-01');
  if (start) query.where('date', '>=', start + '-01');
  if (line.section === 'income') {
    query.where((group) =>
      group
        .whereNull('referenceName')
        .orWhereNotIn(
          'referenceName',
          db('TBYearEnd').select('journalName').whereNotNull('journalName'),
        ),
    );
  }
  return query;
}

export async function ledgerSeries(
  db: Knex,
  line: PlanningLine,
  months: string[],
  closed: string | null,
): Promise<Array<number | null>> {
  const last = months.filter((month) => closed && month <= closed).at(-1);
  if (!last || !line.accounts.length) return months.map(() => null);
  const query = ledger(
    db,
    line,
    last,
    line.basis === 'movement' ? months[0] : undefined,
  );
  const rows = (await query
    .select(db.raw('substr(date, 1, 7) as month'))
    .select(db.raw('sum(' + amountSql(line) + ') as cents'))
    .groupByRaw('substr(date, 1, 7)')
    .orderByRaw('substr(date, 1, 7)')) as unknown as Array<{
    month: string;
    cents: number;
  }>;
  const movement = new Map(rows.map((row) => [row.month, row.cents]));
  let balance = rows
    .filter((row) => row.month < months[0])
    .reduce((sum, row) => sum + row.cents, 0);
  return months.map((month) => {
    if (month > last) return null;
    const value = movement.get(month) ?? 0;
    balance += value;
    return (line.basis === 'closing' ? balance : value) / 100;
  });
}

export async function ledgerDetail(
  db: Knex,
  line: PlanningLine,
  month: string,
  limit: number,
  offset: number,
) {
  const query = ledger(db, line, month, line.basis === 'movement' ? month : undefined);
  const rows = await query
    .select(
      'name',
      'date',
      'account',
      'party',
      'referenceType',
      'referenceName',
      'debit',
      'credit',
    )
    .select(db.raw(amountSql(line) + ' as cents'))
    .orderBy('date', 'desc')
    .orderBy('name', 'desc')
    .limit(limit + 1)
    .offset(offset);
  return {
    transactions: rows
      .slice(0, limit)
      .map(({ cents, ...row }) => ({ ...row, amount: cents / 100 })),
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}

export function variance(actual: number | null, reference: number | null) {
  if (actual === null || reference === null) return { amount: null, percent: null };
  const amount = Math.round((actual - reference) * 100) / 100;
  return { amount, percent: reference === 0 ? null : amount / Math.abs(reference) };
}
