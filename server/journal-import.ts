import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { cents, fromCents } from './engine/bank-parse';

/**
 * Journal CSV importer.
 *
 * Contract (header must match exactly):
 *   date,description,amount,debitAccount,creditAccount,reference
 *
 * Each row becomes one submitted JournalEntry:
 *   Dr debitAccount amount / Cr creditAccount amount, userRemark = description
 *   (+ " Paid with: <reference>" when reference is set).
 *
 * The idempotency key is derived from the row content plus the count of
 * earlier identical rows in the same file, so re-runs never double post and
 * two real, identical charges on one day both post.
 */

export const JOURNAL_CSV_HEADER = [
  'date',
  'description',
  'amount',
  'debitAccount',
  'creditAccount',
  'reference',
] as const;

export type JournalRow = {
  line: number;
  date: string;
  description: string;
  amount: string;
  debitAccount: string;
  creditAccount: string;
  reference: string;
  remark: string;
  key: string;
};

export type Call = (
  action: string,
  payload: Record<string, unknown>,
) => Promise<unknown>;

export type ImportSummary = {
  rows: number;
  posted: number;
  replayed: number;
  failed: number;
  totals: Record<string, string>;
};

function splitCsvLine(text: string, line: number): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      cells.push(cell);
      cell = '';
    } else cell += ch;
  }
  if (quoted) throw new Error(`CSV row ${line}: unterminated quote`);
  cells.push(cell);
  return cells;
}

function normalizeAmount(raw: string, line: number): string {
  const text = raw.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text))
    throw new Error(
      `CSV row ${line}: amount must be a positive decimal with at most two places, got "${raw}"`,
    );
  const total = cents(text);
  if (total <= 0n) throw new Error(`CSV row ${line}: amount must be greater than zero`);
  return fromCents(total);
}

function validDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const [y, m, d] = text.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
  );
}

export function parseJournalCsv(text: string): JournalRow[] {
  const lines = text.split(/\r?\n/);
  const header = (lines[0] ?? '').replace(/^\uFEFF/, '').trim();
  if (header !== JOURNAL_CSV_HEADER.join(','))
    throw new Error(
      `CSV header must be "${JOURNAL_CSV_HEADER.join(',')}", got "${header}"`,
    );
  const rows: Array<Omit<JournalRow, 'key'>> = [];
  lines.forEach((raw, index) => {
    if (index === 0 || !raw.trim()) return;
    const line = index + 1;
    const cells = splitCsvLine(raw, line);
    if (cells.length !== JOURNAL_CSV_HEADER.length)
      throw new Error(
        `CSV row ${line}: expected ${JOURNAL_CSV_HEADER.length} columns, got ${cells.length}`,
      );
    const [date, description, amount, debitAccount, creditAccount, reference] = cells.map(
      (cell) => cell.trim(),
    );
    if (!validDate(date)) throw new Error(`CSV row ${line}: invalid date "${date}"`);
    if (!description) throw new Error(`CSV row ${line}: description is required`);
    if (!debitAccount) throw new Error(`CSV row ${line}: debitAccount is required`);
    if (!creditAccount) throw new Error(`CSV row ${line}: creditAccount is required`);
    if (debitAccount === creditAccount)
      throw new Error(`CSV row ${line}: debit and credit use the same account`);
    const normalized = normalizeAmount(amount, line);
    rows.push({
      line,
      date,
      description,
      amount: normalized,
      debitAccount,
      creditAccount,
      reference,
      remark: reference ? `${description}. Paid with: ${reference}` : description,
    });
  });
  if (!rows.length) throw new Error('CSV has no rows');
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const identity = [
      row.date,
      row.description,
      row.amount,
      row.debitAccount,
      row.creditAccount,
    ].join('|');
    const n = seen.get(identity) ?? 0;
    seen.set(identity, n + 1);
    const digest = createHash('sha256').update(`${identity}|${n}`).digest('hex');
    return { ...row, key: `jcsv-${digest.slice(0, 40)}` };
  });
}

function addCents(totals: Map<string, bigint>, account: string, amount: string) {
  totals.set(account, (totals.get(account) ?? 0n) + cents(amount));
}

function formatTotals(totals: Map<string, bigint>): Record<string, string> {
  return Object.fromEntries([...totals].map(([account, value]) => [account, fromCents(value)]));
}

export function summarizeRows(rows: JournalRow[]): Record<string, string> {
  const totals = new Map<string, bigint>();
  for (const row of rows) addCents(totals, row.debitAccount, row.amount);
  return formatTotals(totals);
}

type CreateResult = { result: { name: string; version: string } };
type DocView = { status?: string; data?: { submitted?: unknown; cancelled?: unknown } };

export async function importJournalRows(opts: {
  rows: JournalRow[];
  call: Call;
  log: (line: string) => void;
  every?: number;
}): Promise<ImportSummary> {
  const { rows, call, log } = opts;
  const every = opts.every ?? 50;
  const totals = new Map<string, bigint>();
  let posted = 0;
  let replayed = 0;
  for (const [index, row] of rows.entries()) {
    try {
      const created = (await call('document.create', {
        schema: 'JournalEntry',
        data: {
          entryType: 'Journal Entry',
          date: row.date,
          userRemark: row.remark,
          accounts: [
            { account: row.debitAccount, debit: row.amount, credit: '0' },
            { account: row.creditAccount, debit: '0', credit: row.amount },
          ],
        },
        idempotencyKey: `${row.key}-c`,
      })) as CreateResult;
      // A replayed create returns the stored draft response. The document
      // itself tells the truth: if it is already posted, this row was done.
      const current = (await call('document.get', {
        schema: 'JournalEntry',
        name: created.result.name,
      })) as DocView;
      if (current.status === 'Cancelled' || current.data?.cancelled)
        throw new Error('The previously imported journal was cancelled. Review the source row before reposting.');
      if (current.data?.submitted) {
        replayed += 1;
      } else {
        await call('document.submit', {
          schema: 'JournalEntry',
          name: created.result.name,
          expectedVersion: created.result.version,
          idempotencyKey: `${row.key}-s`,
        });
        posted += 1;
      }
      addCents(totals, row.debitAccount, row.amount);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `CSV row ${row.line} (${row.date} ${row.description} ${row.amount}): ${message}`,
      );
    }
    if ((index + 1) % every === 0 || index + 1 === rows.length)
      log(`${index + 1}/${rows.length} posted=${posted} replayed=${replayed}`);
  }
  return {
    rows: rows.length,
    posted,
    replayed,
    failed: 0,
    totals: formatTotals(totals),
  };
}

function httpCall(url: string, token: string): Call {
  const base = url.replace(/\/+$/, '');
  return async (action, payload) => {
    const response = await fetch(`${base}/api/v1/operations/${action}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // keep the raw text for the error message
    }
    if (!response.ok) {
      const detail =
        body && typeof body === 'object' && 'error' in body
          ? JSON.stringify((body as { error: unknown }).error)
          : text;
      throw new Error(`${action} -> HTTP ${response.status}: ${detail}`);
    }
    return body;
  };
}

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

export async function runImportJournalCli(args: string[]): Promise<void> {
  const file = argValue(args, '--file');
  const url = argValue(args, '--url');
  const dryRun = args.includes('--dry-run');
  if (!file || (!dryRun && !url))
    throw new Error(
      'Usage: node dist/server.cjs import-journal --file <csv> --url <base url> [--dry-run]  (token in BOOKS_TOKEN)',
    );
  const rows = parseJournalCsv(await readFile(file, 'utf8'));
  const planned = summarizeRows(rows);
  console.log(`${rows.length} rows in ${file}`);
  for (const [account, total] of Object.entries(planned).sort())
    console.log(`  ${account}: ${total}`);
  if (dryRun) {
    console.log('Dry run. Nothing posted.');
    return;
  }
  const token = process.env.BOOKS_TOKEN;
  if (!token) throw new Error('BOOKS_TOKEN is required to post');
  const summary = await importJournalRows({
    rows,
    call: httpCall(url!, token),
    log: (line) => console.log(line),
  });
  console.log(
    `Done. rows=${summary.rows} posted=${summary.posted} replayed=${summary.replayed} failed=${summary.failed}`,
  );
}
