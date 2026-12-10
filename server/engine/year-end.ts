import type { Knex } from 'knex';
import { DateTime } from 'luxon';
import { Actor, AppError } from '../contracts';
import { cents, fromCents } from './bank-parse';
import type { BankPoster } from './bank';

function invalid(code: string, message: string) {
  return new AppError(400, code, message);
}

function calendarDay(value: unknown) {
  if (value instanceof Date) return DateTime.fromJSDate(value).toISODate() || '';
  return String(value || '').slice(0, 10);
}

function groupFlag(value: unknown) {
  return value === true || value === 1 || value === '1';
}

export async function yearEndJournalNames(db: Knex) {
  if (!(await db.schema.hasTable('TBYearEnd'))) return [] as string[];
  const rows = (await db('TBYearEnd').select('journalName')) as Array<{
    journalName?: string;
  }>;
  return rows.map((row) => String(row.journalName || '')).filter(Boolean);
}

export async function resetYearEndAfterCancel(
  db: Knex,
  schema: string,
  documentName: string,
) {
  if (schema !== 'JournalEntry' || !(await db.schema.hasTable('TBYearEnd'))) return;
  const row = (await db('TBYearEnd').where({ journalName: documentName }).first()) as
    | { yearEnd?: string }
    | undefined;
  if (!row?.yearEnd) return;
  await db('TBYearEnd').where({ journalName: documentName }).delete();
  await db('TBPeriodLock').where({ through: row.yearEnd }).delete();
}

export async function closeYear(
  db: Knex,
  actor: Actor,
  payload: { yearEnd: string; reason: string; fiscalYearEnd: unknown },
  poster: BankPoster,
) {
  if (calendarDay(payload.fiscalYearEnd) !== payload.yearEnd)
    throw invalid(
      'invalid_year_end',
      'yearEnd must equal the configured fiscal year end',
    );
  const existing = (await db('TBYearEnd').where({ yearEnd: payload.yearEnd }).first()) as
    | { journalName?: string }
    | undefined;
  if (existing)
    throw new AppError(409, 'year_already_closed', 'That year is already closed');
  const retained = (await db('Account').where({ name: 'Retained Earnings' }).first()) as
    | { rootType?: string; isGroup?: unknown }
    | undefined;
  if (!retained || retained.rootType !== 'Equity' || groupFlag(retained.isGroup))
    throw invalid('invalid_year_end', 'Retained Earnings must be an Equity leaf');
  const leaves = (await db('Account').whereIn('rootType', ['Income', 'Expense'])) as Array<{
    name: string;
    rootType: string;
    isGroup?: unknown;
  }>;
  const nets = new Map<string, { rootType: string; signed: bigint }>();
  for (const account of leaves) {
    if (groupFlag(account.isGroup)) continue;
    nets.set(account.name, { rootType: account.rootType, signed: 0n });
  }
  const rows = (await db('AccountingLedgerEntry').whereRaw('substr(date, 1, 10) <= ?', [
    payload.yearEnd,
  ])) as Array<{
    account?: string;
    debit?: string;
    credit?: string;
    reverted?: unknown;
    reverts?: unknown;
  }>;
  for (const row of rows) {
    if (row.reverted || row.reverts) continue;
    const current = nets.get(String(row.account));
    if (!current) continue;
    current.signed += cents(String(row.debit || '0.00')) - cents(String(row.credit || '0.00'));
  }
  const retainedBefore = (await db('AccountingLedgerEntry')
    .where({ account: 'Retained Earnings' })
    .andWhereRaw('substr(date, 1, 10) <= ?', [payload.yearEnd])) as Array<{
    debit?: string;
    credit?: string;
    reverted?: unknown;
    reverts?: unknown;
  }>;
  let beginning = 0n;
  for (const row of retainedBefore) {
    if (row.reverted || row.reverts) continue;
    beginning += cents(String(row.debit || '0.00')) - cents(String(row.credit || '0.00'));
  }
  const accounts: Array<{ account: string; debit: string; credit: string }> = [];
  let income = 0n;
  let expense = 0n;
  for (const [account, current] of [...nets.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (current.rootType === 'Income' && current.signed < 0n) {
      const amount = fromCents(-current.signed);
      accounts.push({ account, debit: amount, credit: '0' });
      income += -current.signed;
    } else if (current.rootType === 'Expense' && current.signed > 0n) {
      const amount = fromCents(current.signed);
      accounts.push({ account, debit: '0', credit: amount });
      expense += current.signed;
    }
  }
  const netIncome = income - expense;
  if (netIncome > 0n)
    accounts.push({
      account: 'Retained Earnings',
      debit: '0',
      credit: fromCents(netIncome),
    });
  else if (netIncome < 0n)
    accounts.push({
      account: 'Retained Earnings',
      debit: fromCents(-netIncome),
      credit: '0',
    });
  if (!accounts.length)
    throw invalid('invalid_year_end', 'There is no income or expense to close');
  const created = await poster.create('JournalEntry', {
    entryType: 'Journal Entry',
    date: payload.yearEnd,
    referenceNumber: `YEAR-END-${payload.yearEnd.slice(0, 4)}`,
    userRemark: payload.reason,
    accounts,
  });
  await poster.submit('JournalEntry', created.name, created.version);
  const now = new Date().toISOString();
  await db('TBYearEnd').insert({
    yearEnd: payload.yearEnd,
    journalName: created.name,
    actor: actor.id,
    created: now,
  });
  const lock = (await db('TBPeriodLock').where({ through: payload.yearEnd }).first()) as
    | { through?: string }
    | undefined;
  if (!lock) {
    await db('TBPeriodLock').insert({
      through: payload.yearEnd,
      reason: payload.reason,
      actor: actor.id,
      created: now,
    });
  }
  return {
    yearEnd: payload.yearEnd,
    journalName: created.name,
    beginningRetainedEarnings: fromCents(-beginning),
    netIncome: fromCents(netIncome),
    endingRetainedEarnings: fromCents(-beginning + netIncome),
  };
}
