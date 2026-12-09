import type { IWorkbookData } from '@univerjs/core';
import { AppError } from '../contracts';
import type { PlanningLine, PlanningMapping } from '../workbook-contract';
import { monthsOf } from './planning-actuals';
import { addressOf } from './planning-cells';
import { addPlanSheet } from './planning-model';

const drivers = 'books-operating-inputs';
const schedule = 'books-operating-schedule';
const output = 'books-operating-statements';
const deals = 16;
const hires = 16;
type Formula = { f: string };
type Row = Array<string | number | Formula | null>;

function formula(f: string): Formula {
  return { f: '=' + f };
}

function monthNumber(month: string) {
  return Number(month.slice(0, 4)) * 12 + Number(month.slice(5));
}

function ordinal(reference: string) {
  return '(INT(' + reference + '/100)*12+MOD(' + reference + ',100))';
}

const rows: Array<
  Pick<PlanningLine, 'key' | 'label' | 'section' | 'normal' | 'metric'>
> = [
  {
    key: 'revenue',
    label: 'Earned revenue',
    section: 'income',
    normal: 'credit',
    metric: 'revenue',
  },
  {
    key: 'delivery',
    label: 'Delivery costs',
    section: 'income',
    normal: 'debit',
    metric: 'directCosts',
  },
  { key: 'payroll', label: 'Personnel costs', section: 'income', normal: 'debit' },
  {
    key: 'opex',
    label: 'Other operating expenses',
    section: 'income',
    normal: 'debit',
  },
  { key: 'gross-profit', label: 'Gross profit', section: 'income', normal: 'credit' },
  { key: 'profit', label: 'Operating profit', section: 'income', normal: 'credit' },
  {
    key: 'cash',
    label: 'Closing cash',
    section: 'balance',
    normal: 'debit',
    metric: 'cash',
  },
  {
    key: 'receivables',
    label: 'Accounts receivable',
    section: 'balance',
    normal: 'debit',
  },
  { key: 'deferred', label: 'Deferred revenue', section: 'balance', normal: 'credit' },
  {
    key: 'equity',
    label: 'Opening equity and retained operating profit',
    section: 'balance',
    normal: 'credit',
  },
  { key: 'billed', label: 'Contract billings', section: 'cashflow', normal: 'credit' },
  { key: 'receipts', label: 'Collections', section: 'cashflow', normal: 'debit' },
  {
    key: 'payments',
    label: 'Operating payments',
    section: 'cashflow',
    normal: 'credit',
  },
  {
    key: 'net-cash',
    label: 'Net operating cash flow',
    section: 'cashflow',
    normal: 'debit',
  },
];

export function addDriverSheets(
  snapshot: IWorkbookData,
  startMonth: string,
  months: number,
) {
  if ([drivers, schedule, output].some((id) => Object.hasOwn(snapshot.sheets, id)))
    throw new AppError(
      409,
      'driver_sheets_exist',
      'This workbook already has operating driver tables.',
    );
  const mapping: PlanningMapping = {
    startMonth,
    months,
    lines: rows.map((line, i) => ({
      ...line,
      sheet: output,
      firstCell: 'B' + (i + 3),
      basis: line.section === 'balance' ? 'closing' : 'movement',
      ...(line.metric === 'cash' ? { openingCell: 'B18' } : {}),
      accounts: [],
    })),
  };
  const periods = monthsOf(mapping);
  const contractHeader = [
    'Contract',
    'Start (YYYYMM)',
    'Term months',
    'Total price',
    'Billing (Upfront or Monthly)',
    'Collection lag months',
    'Delivery cost per month',
  ];
  const staffHeader = ['Role or person', 'Start (YYYYMM)', 'Loaded monthly cost'];
  const inputs: Row[] = [
    ['Opening cash', 0],
    ['Monthly other operating expenses', 0],
    [],
    contractHeader,
    ...Array.from({ length: deals }, (): Row => []),
    [],
    staffHeader,
    ...Array.from({ length: hires }, (): Row => []),
  ];
  addPlanSheet(snapshot, drivers, 'Operating Inputs', inputs);

  const scheduleRows: Row[] = [['Schedule', ...periods]];
  const componentRows: Record<string, string> = {};
  const input = "'Operating Inputs'!";
  const components = ['Earned', 'Billings', 'Collections', 'Delivery', 'Payroll'];
  for (const component of components) {
    const first = scheduleRows.length + 1;
    const staff = component === 'Payroll';
    for (let i = 0; i < (staff ? hires : deals); i++) {
      const n = i + (staff ? deals + 7 : 5);
      const ref = (column: string) => input + '$' + column + '$' + n;
      const start = ordinal(ref('B'));
      scheduleRows.push([
        formula(ref('A') + '&""'),
        ...periods.map((month) => {
          const elapsed = '(' + monthNumber(month) + '-' + start + ')';
          if (staff)
            return formula(
              'IF(AND(' + ref('A') + '<>"",' + elapsed + '>=0),' + ref('C') + ',0)',
            );
          const term = ref('C');
          const price = ref('D');
          const monthly = price + '/' + term;
          const guard = 'IF(OR(' + ref('A') + '="",' + term + '<1),0,';
          const within = (offset: string) =>
            'AND(' + offset + '>=0,' + offset + '<' + term + ')';
          if (component === 'Earned')
            return formula(guard + 'IF(' + within(elapsed) + ',' + monthly + ',0))');
          if (component === 'Delivery')
            return formula(guard + 'IF(' + within(elapsed) + ',' + ref('G') + ',0))');
          const billedAt =
            component === 'Billings' ? elapsed : '(' + elapsed + '-' + ref('F') + ')';
          return formula(
            guard +
              'IF(' +
              ref('E') +
              '="Monthly",IF(' +
              within(billedAt) +
              ',' +
              monthly +
              ',0),IF(' +
              billedAt +
              '=0,' +
              price +
              ',0)))',
          );
        }),
      ]);
    }
    componentRows[component] = String(scheduleRows.length + 1);
    scheduleRows.push([
      component,
      ...periods.map((_, i) => {
        const column = addressOf(0, i + 1).slice(0, -1);
        return formula(
          'SUM(' + column + first + ':' + column + scheduleRows.length + ')',
        );
      }),
    ]);
  }
  addPlanSheet(snapshot, schedule, 'Operating Schedules', scheduleRows);
  const statements: Row[] = [
    ['USD', ...periods],
    [],
    ...rows.map((line): Row => [line.label]),
  ];
  statements.push([], ['Opening cash', formula(input + 'B1')]);
  for (let i = 0; i < periods.length; i++) {
    const column = addressOf(0, i + 1).slice(0, -1);
    const local = (n: number) => column + n;
    const ref = (key: string) => "'Operating Schedules'!" + column + componentRows[key];
    const cumulative = (n: number) => 'SUM($B' + n + ':' + local(n) + ')';
    const formulas = [
      ref('Earned'),
      ref('Delivery'),
      ref('Payroll'),
      input + '$B$2',
      local(3) + '-' + local(4),
      local(7) + '-' + local(5) + '-' + local(6),
      '$B$18+' + cumulative(16),
      cumulative(13) + '-' + cumulative(14),
      cumulative(13) + '-' + cumulative(3),
      '$B$18+' + cumulative(8),
      ref('Billings'),
      ref('Collections'),
      'SUM(' + local(4) + ':' + local(6) + ')',
      local(14) + '-' + local(15),
    ];
    formulas.forEach((value, index) => statements[index + 2].push(formula(value)));
  }
  addPlanSheet(snapshot, output, 'Operating Statements', statements);
  return mapping;
}
