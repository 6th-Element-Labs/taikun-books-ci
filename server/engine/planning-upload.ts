import ExcelJS from 'exceljs';
import { fromBuffer } from 'yauzl';
import type { ICellData, IWorkbookData, IWorksheetData } from '@univerjs/core';
import { AppError } from '../contracts';
import {
  maxUploadBytes,
  maxWorkbookCells,
  maxWorkbookColumns,
  maxWorkbookRows,
  maxWorkbookSheets,
} from '../workbook-contract';

const expandedBytes = 32_000_000;
const maxEntries = 512;

function verifyArchive(bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    fromBuffer(
      bytes,
      { lazyEntries: true, validateEntrySizes: true },
      (error, archive) => {
        if (error || !archive) {
          reject(error ?? new Error('Invalid Excel archive'));
          return;
        }
        let size = 0;
        let sheets = 0;
        const fail = (error: Error) => {
          archive.close();
          reject(error);
        };
        archive.on('error', fail);
        archive.on('end', resolve);
        archive.on('entry', (entry) => {
          size += entry.uncompressedSize;
          if (/^xl\/worksheets\/[^/]+\.xml$/i.test(entry.fileName)) sheets += 1;
          if (
            archive.entryCount > maxEntries ||
            size > expandedBytes ||
            sheets > maxWorkbookSheets
          ) {
            fail(new Error('Excel archive exceeds workbook limits'));
            return;
          }
          if (entry.fileName.endsWith('/')) {
            archive.readEntry();
            return;
          }
          archive.openReadStream(entry, (error, stream) => {
            if (error || !stream) {
              fail(error ?? new Error('Invalid Excel entry'));
              return;
            }
            stream.on('error', fail);
            stream.on('end', () => archive.readEntry());
            stream.resume();
          });
        });
        archive.readEntry();
      },
    );
  });
}

function excelCell(cell: ExcelJS.Cell): ICellData {
  const formula = cell.formula;
  const value = formula ? cell.result : cell.value;
  const result: ICellData = {};
  if (formula) result.f = '=' + formula;
  if (value instanceof Date) {
    result.v = value.getTime() / 86_400_000 + 25569;
    result.t = 2;
  } else if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'string'
  ) {
    result.v = typeof value === 'boolean' ? Number(value) : value;
    result.t = typeof value === 'number' ? 2 : typeof value === 'boolean' ? 3 : 1;
  } else if (value !== null && value !== undefined) {
    result.v = cell.text;
    result.t = 1;
  }
  if (cell.numFmt && cell.numFmt !== 'General')
    result.s = { n: { pattern: cell.numFmt } };
  return result;
}

export async function readExcelWorkbook(filename: string, contentBase64: string) {
  if (!/\.xlsx$/i.test(filename))
    throw new AppError(400, 'unsupported_workbook', 'Choose an Excel .xlsx file.');
  const bytes = Buffer.from(contentBase64, 'base64');
  if (
    !bytes.length ||
    bytes.length > maxUploadBytes ||
    bytes.toString('base64') !== contentBase64
  )
    throw new AppError(
      400,
      'invalid_workbook_file',
      'Choose a valid .xlsx file up to 4.5 MB.',
    );
  const workbook = new ExcelJS.Workbook();
  try {
    await verifyArchive(bytes);
    await workbook.xlsx.load(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
  } catch {
    throw new AppError(
      400,
      'invalid_workbook_file',
      'Books could not read this .xlsx file within its workbook limits.',
    );
  }
  if (!workbook.worksheets.length || workbook.worksheets.length > maxWorkbookSheets)
    throw new AppError(
      400,
      'workbook_sheet_limit',
      'A workbook must contain 1 to 24 worksheets.',
    );

  const sheetOrder: string[] = [];
  const sheets: IWorkbookData['sheets'] = {};
  let populatedCells = 0;
  for (const worksheet of workbook.worksheets) {
    const id = 'sheet-' + worksheet.id;
    const cellData: NonNullable<IWorksheetData['cellData']> = {};
    let lastRow = 0;
    let lastColumn = 0;
    worksheet.eachRow((row) => {
      row.eachCell((cell, column) => {
        if (cell.isMerged && cell.master !== cell) return;
        populatedCells += 1;
        if (
          row.number > maxWorkbookRows ||
          column > maxWorkbookColumns ||
          populatedCells > maxWorkbookCells
        )
          throw new AppError(
            400,
            'workbook_cell_limit',
            'The workbook exceeds the supported row, column, or populated cell limits.',
          );
        lastRow = Math.max(lastRow, row.number);
        lastColumn = Math.max(lastColumn, column);
        (cellData[row.number - 1] ??= {})[column - 1] = excelCell(cell);
      });
    });
    sheetOrder.push(id);
    sheets[id] = {
      id,
      name: worksheet.name,
      rowCount: Math.max(lastRow, 100),
      columnCount: Math.max(lastColumn, 26),
      cellData,
    };
  }
  return {
    name: filename.slice(0, -5).trim() || 'Imported workbook',
    sheetOrder,
    sheets,
  };
}
