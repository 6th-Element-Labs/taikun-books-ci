import type { ICellData, IWorkbookData } from '@univerjs/core';
import { AppError } from '../contracts';
import { maxWorkbookRows, maxWorkbookColumns } from '../workbook-contract';

function invalid(message: string): never {
  throw new AppError(400, 'invalid_workbook', message);
}

export function coordinates(address: string) {
  const match = /^([A-Z]+)([1-9]\d*)$/.exec(address.toUpperCase());
  if (!match) invalid('Enter a cell address such as B2.');
  let column = 0;
  for (const letter of match[1]) column = column * 26 + letter.charCodeAt(0) - 64;
  const row = Number(match[2]);
  if (row > maxWorkbookRows || column > maxWorkbookColumns)
    invalid('The cell is outside the supported range.');
  return { row: row - 1, column: column - 1 };
}

export function addressOf(row: number, column: number) {
  const quotient = Math.floor(column / 26);
  const prefix = quotient ? String.fromCharCode(64 + quotient) : '';
  return prefix + String.fromCharCode(65 + (column % 26)) + String(row + 1);
}

export function sheetByName(snapshot: IWorkbookData, name: string) {
  const sheet = Object.hasOwn(snapshot.sheets, name)
    ? snapshot.sheets[name]
    : Object.values(snapshot.sheets).find(
        (sheet) => sheet.name?.toLowerCase() === name.toLowerCase(),
      );
  if (!sheet || typeof sheet !== 'object') invalid('Worksheet not found.');
  return sheet;
}

export function describeCell(cell?: ICellData | null) {
  const text = cell?.p?.body?.dataStream?.replace(/\r?\n$/, '') ?? null;
  return {
    value: cell?.t === 3 && cell.v != null ? Boolean(cell.v) : (cell?.v ?? text),
    formula: cell?.f ?? null,
  };
}
