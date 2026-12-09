import type { IWorkbookData } from '@univerjs/core';
import ExcelJS from 'exceljs';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { AppError } from '../contracts';
import { describeCell } from './planning-cells';
import type { compareSummary } from './planning-model';

export type BoardVariance = {
  month: string;
  label: string;
  actual: number;
  forecastOrBudget: number;
  difference: number;
  reference: 'Forecast' | 'Budget';
  explanation: string | null;
};
export type BoardSummary = {
  name: string;
  version: number;
  created: string;
  through: string | null;
  metrics: ReturnType<typeof compareSummary>;
  variances: BoardVariance[];
};

export async function excelModel(snapshot: IWorkbookData) {
  const file = new ExcelJS.Workbook();
  file.calcProperties.fullCalcOnLoad = true;
  const names = new Set<string>();
  for (const id of snapshot.sheetOrder) {
    const source = snapshot.sheets[id];
    const name = source.name;
    if (
      name.length > 31 ||
      /[*?:\\/\[\]]/.test(name) ||
      /^(?:'|history$)|'$/.test(name.toLowerCase()) ||
      names.has(name.toLowerCase())
    ) {
      throw new AppError(
        400,
        'invalid_excel_sheet_name',
        'Rename the worksheet "' +
          name +
          '" to an Excel-compatible name before exporting.',
      );
    }
    names.add(name.toLowerCase());
    const sheet = file.addWorksheet(name);
    for (const [row, columns] of Object.entries(source.cellData ?? {})) {
      for (const [column, data] of Object.entries(columns)) {
        const cell = sheet.getCell(Number(row) + 1, Number(column) + 1);
        const { value, formula } = describeCell(data);
        if (formula && value !== null)
          cell.value = { formula: formula.slice(1), result: value };
        else if (formula) cell.value = { formula: formula.slice(1) };
        else cell.value = value;
        const style = typeof data.s === 'string' ? snapshot.styles?.[data.s] : data.s;
        if (style?.n?.pattern) cell.numFmt = style.n.pattern;
      }
    }
  }
  return Buffer.from(await file.xlsx.writeBuffer());
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
function money(value: number | null) {
  return value === null ? 'Unavailable' : usd.format(value);
}

export async function boardPdf(board: BoardSummary) {
  const file = await PDFDocument.create();
  file.setTitle('Books Planning - ' + board.name);
  const page = file.addPage([612, 792]);
  const regular = await file.embedFont(StandardFonts.Helvetica);
  const bold = await file.embedFont(StandardFonts.HelveticaBold);
  const text = (
    value: string,
    x: number,
    y: number,
    size = 11,
    strong = false,
    width = 532,
  ) => {
    const font = strong ? bold : regular;
    const chars = new Set(font.getCharacterSet());
    let safe = Array.from(value.normalize('NFC'), (letter) =>
      chars.has(letter.codePointAt(0)!) ? letter : '?',
    ).join('');
    while (font.widthOfTextAtSize(safe, size) > width) safe = safe.slice(0, -1);
    page.drawText(
      safe !== value && safe.length < value.length ? safe.slice(0, -3) + '...' : safe,
      { x, y, size, font, color: rgb(0.1, 0.16, 0.2) },
    );
  };
  page.drawRectangle({
    x: 40,
    y: 746,
    width: 36,
    height: 5,
    color: rgb(0.14, 0.57, 0.12),
  });
  text('Books Planning', 40, 720, 13, true);
  text(board.name, 40, 676, 28, true);
  text('Workbook version ' + board.version + '  |  ' + board.created, 40, 650);
  text('Actuals through ' + (board.through ?? 'no closed month in view'), 40, 628);
  text('Forecast outlook', 40, 576, 17, true);
  const { metrics } = board;
  const values = [
    [
      'Gross margin',
      metrics.grossMargin === null
        ? 'Unavailable'
        : (metrics.grossMargin * 100).toFixed(1) + '%',
    ],
    ['Ending cash', money(metrics.closingCash)],
    [
      'Cash low point',
      metrics.lowestCash
        ? money(metrics.lowestCash.amount) + ' (' + metrics.lowestCash.month + ')'
        : 'Unavailable',
    ],
    [
      'Cash runway',
      metrics.firstNegativeCashMonth
        ? metrics.monthsBeforeNegativeCash +
          ' months (below zero in ' +
          metrics.firstNegativeCashMonth +
          ')'
        : metrics.lowestCash
          ? 'No shortfall in forecast'
          : 'Unavailable',
    ],
  ];
  values.forEach(([label, value], i) => {
    text(label, 40, 550 - 23 * i);
    text(value, 260, 550 - 23 * i, 11, true);
  });
  text('Largest variances in the latest closed month', 40, 425, 17, true);
  if (!board.variances.length)
    text('No comparable approved forecast or budget for this period.', 40, 393);
  board.variances.slice(0, 5).forEach((row, i) => {
    const y = 395 - 56 * i;
    text(row.label, 40, y, 11, true, 320);
    text(money(row.difference), 397, y, 11, true, 175);
    text(
      'Actual ' +
        money(row.actual) +
        '  |  ' +
        row.reference +
        ' ' +
        money(row.forecastOrBudget),
      40,
      y - 16,
      10,
    );
    if (row.explanation) text(row.explanation.replace(/\s+/g, ' '), 40, y - 31, 10);
  });
  return Buffer.from(await file.save());
}
