import { createHash } from 'node:crypto';
import { AppError } from '../contracts';

export type BankFormat = 'csv' | 'ofx';
export type ParsedBankLine = {
  date: string;
  amount: string;
  payee: string;
  memo: string;
  fitId: string;
  raw: string;
  ordinal: number;
};

const invalid = (message: string) => new AppError(400, 'invalid_import', message);

/** Signed integer cents from a canonical amount string. No Number(). */
export function cents(amount: string): bigint {
  const negative = amount.startsWith('-');
  const body = negative ? amount.slice(1) : amount;
  const [whole, fraction = '00'] = body.split('.');
  const value = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0').slice(0, 2));
  return negative ? -value : value;
}

export function fromCents(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / 100n;
  const fraction = abs % 100n;
  return `${negative ? '-' : ''}${whole}.${fraction.toString().padStart(2, '0')}`;
}

/** Signed two-decimal string from a bank amount. String arithmetic only; no Number(). */
export function canonicalAmount(value: string): string {
  let text = value.trim().replace(/[$,\s]/g, '');
  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }
  const match = text.match(/^([+-])?(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) throw invalid(`Invalid amount ${value}`);
  if (match[1] === '-') negative = !negative;
  const whole = match[2].replace(/^0+(?=\d)/, '');
  const frac = (match[3] || '').padEnd(2, '0');
  if (/^0*$/.test(whole + frac)) throw invalid(`Zero amount ${value}`);
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

function pad(n: number) {
  return n < 10 ? `0${n}` : String(n);
}

function calendarDate(year: string, month: string, day: string) {
  const iso = `${year}-${month}-${day}`;
  const stamp = Date.parse(`${iso}T00:00:00Z`);
  if (Number.isNaN(stamp) || new Date(stamp).toISOString().slice(0, 10) !== iso)
    throw invalid(`Invalid date ${iso}`);
  return iso;
}

function isoDate(value: string) {
  const raw = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return calendarDate(...(raw.split('-') as [string, string, string]));
  const us = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return calendarDate(us[3], pad(Number(us[1])), pad(Number(us[2])));
  if (/^\d{8}/.test(raw)) return calendarDate(raw.slice(0, 4), raw.slice(4, 6), raw.slice(6, 8));
  throw invalid(`Invalid date ${value}`);
}

/** RFC 4180: quoted fields, embedded commas/newlines, doubled quotes. */
export function parseCsvRows(content: string): string[][] {
  const text = content.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') {
      if (cell !== '') throw invalid('Quote inside an unquoted field');
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (quoted) throw invalid('Unterminated quote');
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((value) => value.trim() !== ''));
}

function tag(block: string, name: string) {
  const match = block.match(new RegExp(`<${name}>([^<\\n]+)`, 'i'));
  return match?.[1]?.trim() || '';
}

function withOrdinals(lines: Omit<ParsedBankLine, 'ordinal'>[]): ParsedBankLine[] {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const ordinal = (seen.get(line.raw) || 0) + 1;
    seen.set(line.raw, ordinal);
    return { ...line, ordinal };
  });
}

export function parseBankFile(format: BankFormat, content: string): ParsedBankLine[] {
  if (format === 'csv') {
    const rows = parseCsvRows(content);
    if (rows.length < 2) throw invalid('CSV needs a header and rows');
    const header = rows[0].map((h) => h.trim().toLowerCase());
    const dateAt = header.indexOf('date');
    const amountAt = header.indexOf('amount');
    if (dateAt < 0 || amountAt < 0)
      throw invalid('CSV requires date and amount columns');
    const payeeAt = header.indexOf('payee');
    const memoAt = header.indexOf('memo');
    const fitAt = header.indexOf('fitid');
    const currencyAt = header.indexOf('currency');
    return withOrdinals(
      rows.slice(1).map((cols, index) => {
        if (cols.length !== header.length)
          throw invalid(
            `Row ${index + 2} has ${cols.length} columns; header has ${header.length}`,
          );
        if (currencyAt >= 0 && cols[currencyAt].trim().toUpperCase() !== 'USD')
          throw invalid('Statement currency must be USD');
        const date = isoDate(cols[dateAt]);
        const amount = canonicalAmount(cols[amountAt]);
        const payee = payeeAt >= 0 ? cols[payeeAt].trim() : '';
        const memo = memoAt >= 0 ? cols[memoAt].trim() : '';
        const fitId = fitAt >= 0 ? cols[fitAt].trim() : '';
        const raw = [date, amount, payee, memo, fitId].join('|');
        return { date, amount, payee, memo, fitId, raw };
      }),
    );
  }
  const currencies = [...content.matchAll(/<CURDEF>([^<\n]+)/gi)];
  if (currencies.some(([, code]) => code.trim().toUpperCase() !== 'USD'))
    throw invalid('Statement currency must be USD');
  const blocks = content.split(/<STMTTRN>/i).slice(1);
  if (!blocks.length) throw invalid('OFX has no STMTTRN rows');
  return withOrdinals(
    blocks.map((block) => {
      const date = isoDate(tag(block, 'DTPOSTED'));
      const amount = canonicalAmount(tag(block, 'TRNAMT'));
      const payee = tag(block, 'NAME');
      const memo = tag(block, 'MEMO');
      const fitId = tag(block, 'FITID');
      const raw = [date, amount, payee, memo, fitId].join('|');
      return { date, amount, payee, memo, fitId, raw };
    }),
  );
}

export function fingerprint(
  bankAccount: string,
  line: Pick<ParsedBankLine, 'date' | 'amount' | 'fitId' | 'raw' | 'ordinal'>,
) {
  const identity = line.fitId || `${line.raw}#${line.ordinal}`;
  const body = [bankAccount, line.date, line.amount, identity].join('\n');
  return createHash('sha256').update(body).digest('hex');
}
