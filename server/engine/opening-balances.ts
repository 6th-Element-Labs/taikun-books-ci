import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { AppError } from '../contracts';
import { cents, fromCents, parseCsvRows } from './bank-parse';

const header = ['sourceAccount', 'account', 'debit', 'credit'];
type OpeningInput = { date: string; sourceLabel: string; content: string };

function amount(raw: string, row: number) {
  if (!raw) return 0n;
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(raw))
    throw new AppError(
      400,
      'invalid_opening_csv',
      `Row ${row} requires a USD amount with at most two decimal places`,
    );
  return cents(raw);
}

function parseOpeningRows(content: string) {
  const rows = parseCsvRows(content);
  const fields = rows.shift()?.map((field) => field.trim());
  if (JSON.stringify(fields) !== JSON.stringify(header))
    throw new AppError(
      400,
      'invalid_opening_csv',
      'Use the header sourceAccount,account,debit,credit',
    );
  if (rows.length < 2 || rows.length > 200)
    throw new AppError(
      400,
      'invalid_opening_csv',
      'Include between 2 and 200 balance rows',
    );
  return rows.map((values, index) => {
    const line = index + 2;
    const [sourceAccount, account, debit, credit] = values.map((value) => value.trim());
    if (
      values.length !== header.length ||
      !sourceAccount ||
      !account ||
      sourceAccount.length > 160 ||
      account.length > 160
    )
      throw new AppError(
        400,
        'invalid_opening_csv',
        `Row ${line} needs a source account, Books account, debit and credit`,
      );
    const dr = amount(debit, line),
      cr = amount(credit, line);
    if ((dr === 0n) === (cr === 0n))
      throw new AppError(
        400,
        'invalid_opening_csv',
        `Row ${line} must have one positive debit or credit`,
      );
    return {
      line,
      sourceAccount,
      account,
      debit: fromCents(dr),
      credit: fromCents(cr),
    };
  });
}

export async function openingPreview(db: Knex, payload: OpeningInput) {
  const rows = parseOpeningRows(payload.content);
  const accounts = await db('Account').select(
    'name',
    'isGroup',
    'rootType',
    'accountType',
  );
  const chart = new Map(accounts.map((account) => [account.name, account]));
  const hasLedger = Boolean(await db('AccountingLedgerEntry').select('name').first());
  const lastClose = await db('TBPeriodLock')
    .select('through')
    .orderBy('through', 'desc')
    .first();
  const issues: string[] = [];
  if (hasLedger)
    issues.push('Opening balances can be posted only before the first ledger entry');
  if (lastClose && lastClose.through >= payload.date)
    issues.push(`The books are closed through ${lastClose.through}`);
  const warnings = new Set<string>();
  let debit = 0n,
    credit = 0n;
  for (const row of rows) {
    debit += cents(row.debit);
    credit += cents(row.credit);
    const target = chart.get(row.account);
    if (
      !target ||
      target.isGroup ||
      !['Asset', 'Liability', 'Equity'].includes(target.rootType)
    )
      issues.push(
        `Row ${row.line}: map ${row.sourceAccount} to a balance sheet posting account`,
      );
    if (target && ['Receivable', 'Payable'].includes(target.accountType))
      warnings.add(
        'Control-account opening balances appear as unallocated activity in aging reports.',
      );
  }
  if (debit !== credit) issues.push('Total debits must equal total credits');
  const digest = createHash('sha256')
    .update(JSON.stringify({ date: payload.date, source: payload.sourceLabel, rows }))
    .digest('hex');
  return {
    date: payload.date,
    sourceLabel: payload.sourceLabel,
    rows,
    debit: fromCents(debit),
    credit: fromCents(credit),
    difference: fromCents(debit - credit),
    warnings: [...warnings],
    issues,
    canPost: issues.length === 0,
    digest,
  };
}
