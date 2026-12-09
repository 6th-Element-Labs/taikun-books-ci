import type { Knex } from 'knex';
import { AppError, date } from '../contracts';
import { fromCents } from './bank-parse';

export const agingTitles = {
  AgedReceivables: 'Accounts receivable aging',
  AgedPayables: 'Accounts payable aging',
} as const;
export type AgingReport = keyof typeof agingTitles;

export function isAgingReport(name: string): name is AgingReport {
  return Object.hasOwn(agingTitles, name);
}

type LedgerActivity = {
  account: string;
  party: string;
  referenceType: string;
  referenceName: string;
  postedDate: string;
  balance: bigint;
};
type AgeLine = LedgerActivity & {
  dueDate: string;
  aged: boolean;
};
type Invoice = {
  name: string;
  dueDate: string | null;
};
type Allocation = {
  parent: string;
  referenceName: string;
  amount: string;
};

const scale = 10n ** 18n;
const cent = scale / 100n;
const abs = (amount: bigint) => (amount < 0n ? -amount : amount);

function units(value: string | null): bigint {
  const text = value || '0';
  const sign = text.startsWith('-') ? -1n : 1n;
  const [whole, fraction = ''] = text.replace(/^-/, '').split('.');
  return sign * (BigInt(whole) * scale + BigInt(fraction.padEnd(18, '0')));
}

function usd(value: bigint) {
  const rounded = (abs(value) + cent / 2n) / cent;
  return fromCents(value < 0n ? -rounded : rounded);
}

function key(...fields: string[]) {
  return JSON.stringify(fields);
}

async function ledgerActivity(
  db: Knex,
  accountType: 'Receivable' | 'Payable',
  asOf: string,
) {
  const ledger = await db('AccountingLedgerEntry as entry')
    .join('Account as account', 'account.name', 'entry.account')
    .where({ 'entry.reverted': 0, 'account.accountType': accountType })
    .whereRaw('substr(entry.date, 1, 10) <= ?', [asOf])
    .select(
      'entry.account',
      'entry.party',
      'entry.referenceType',
      'entry.referenceName',
      'entry.date',
      'entry.debit',
      'entry.credit',
    )
    .orderBy('entry.date')
    .orderBy('entry.name');
  const grouped = new Map<string, LedgerActivity>();
  for (const entry of ledger) {
    const party = entry.party || '';
    const movement = units(entry.debit) - units(entry.credit);
    const id = key(entry.account, party, entry.referenceType, entry.referenceName);
    let activity = grouped.get(id);
    if (!activity) {
      activity = {
        account: entry.account,
        party,
        referenceType: entry.referenceType,
        referenceName: entry.referenceName,
        postedDate: entry.date.slice(0, 10),
        balance: 0n,
      };
      grouped.set(id, activity);
    }
    activity.balance += accountType === 'Receivable' ? movement : -movement;
  }
  return [...grouped.values()];
}

async function applications(db: Knex, schema: 'SalesInvoice' | 'PurchaseInvoice') {
  const rows = (await db('PaymentFor as allocation')
    .join('Payment as payment', 'payment.name', 'allocation.parent')
    .where({ 'allocation.referenceType': schema, 'payment.submitted': 1 })
    .where((query) =>
      query.where('payment.cancelled', 0).orWhereNull('payment.cancelled'),
    )
    .select('allocation.parent', 'allocation.referenceName', 'allocation.amount')
    .orderBy('payment.date')
    .orderBy('allocation.idx')) as Allocation[];
  const grouped = new Map<string, Allocation[]>();
  for (const row of rows) {
    const list = grouped.get(row.parent) ?? [];
    list.push(row);
    grouped.set(row.parent, list);
  }
  return grouped;
}

function applyPayment(
  payment: LedgerActivity,
  allocations: Allocation[],
  invoices: Map<string, AgeLine>,
) {
  for (const allocation of allocations) {
    const invoice = invoices.get(
      key(payment.account, payment.party, allocation.referenceName),
    );
    if (
      !invoice ||
      invoice.postedDate > payment.postedDate ||
      invoice.balance === 0n ||
      payment.balance === 0n ||
      invoice.balance > 0n === payment.balance > 0n
    )
      continue;
    const applied = [
      abs(units(allocation.amount)),
      abs(payment.balance),
      abs(invoice.balance),
    ].reduce((min, amount) => (amount < min ? amount : min));
    const signed = payment.balance < 0n ? -applied : applied;
    invoice.balance += signed;
    payment.balance -= signed;
  }
}

const amountColumns = [
  ['current', 'Current'],
  ['under30', '1–30'],
  ['under60', '31–60'],
  ['under90', '61–90'],
  ['over90', '91+'],
  ['unallocated', 'Unallocated'],
  ['balance', 'Total'],
];
const bucket = (days: number) =>
  days <= 0 ? 0 : days <= 30 ? 1 : days <= 60 ? 2 : days <= 90 ? 3 : 4;
const linkedRecord = (schema: string, name: string) =>
  ['SalesInvoice', 'PurchaseInvoice', 'Payment', 'JournalEntry'].includes(schema) &&
  name
    ? { schema, name }
    : undefined;
const textCell = (value: string, record?: { schema: string; name: string }) => ({
  value,
  ...(record ? { record } : {}),
});
const moneyCells = (values: bigint[]) =>
  values.map((value) => ({
    value: usd(value),
    rawValue: usd(value),
    align: 'right',
  }));

export async function runAgingReport(
  db: Knex,
  name: AgingReport,
  filters: Record<string, unknown>,
  now: string,
) {
  const asOf = filters.asOf ?? now.slice(0, 10);
  const view = filters.view ?? 'Detail';
  if (
    Object.keys(filters).some((field) => field !== 'asOf' && field !== 'view') ||
    !date.safeParse(asOf).success ||
    (view !== 'Detail' && view !== 'Summary')
  )
    throw new AppError(
      400,
      'invalid_filter',
      'Use a valid as-of date and choose Detail or Summary',
    );
  const through = String(asOf);
  const receivable = name === 'AgedReceivables';
  const schema = receivable ? 'SalesInvoice' : 'PurchaseInvoice';
  const activity = await ledgerActivity(
    db,
    receivable ? 'Receivable' : 'Payable',
    through,
  );
  const ledgerTotal = activity.reduce((sum, row) => sum + row.balance, 0n);
  const invoiceRows = (await db(schema).select('name', 'dueDate')) as Invoice[];
  const invoiceByName = new Map(invoiceRows.map((invoice) => [invoice.name, invoice]));
  const invoiceBalances = new Map<string, AgeLine>();
  const pending: AgeLine[] = [];
  const paymentApplications = await applications(db, schema);
  for (const movement of activity) {
    const invoice =
      movement.referenceType === schema
        ? invoiceByName.get(movement.referenceName)
        : undefined;
    if (invoice) {
      const dueDate = invoice.dueDate || movement.postedDate;
      const row = { ...movement, dueDate: dueDate.slice(0, 10), aged: true };
      invoiceBalances.set(key(row.account, row.party, row.referenceName), row);
    } else {
      pending.push({ ...movement, dueDate: '', aged: false });
    }
  }
  for (const row of pending) {
    if (row.referenceType === 'Payment')
      applyPayment(
        row,
        paymentApplications.get(row.referenceName) ?? [],
        invoiceBalances,
      );
  }

  const lines = [...invoiceBalances.values(), ...pending].filter(
    (row) => row.balance !== 0n,
  );
  lines.sort(
    (left, right) =>
      left.party.localeCompare(right.party) ||
      left.account.localeCompare(right.account) ||
      left.postedDate.localeCompare(right.postedDate) ||
      left.referenceName.localeCompare(right.referenceName),
  );
  const columns = [
    ['party', 'Contact'],
    ['account', 'Account'],
    ...(view === 'Detail'
      ? [
          ['reference', 'Document'],
          ['date', 'Posted'],
          ['dueDate', 'Due or invoice date'],
        ]
      : []),
    ...amountColumns,
  ].map(([fieldname, label]) => ({ fieldname, label }));
  type Row = {
    cells: Array<ReturnType<typeof textCell> | ReturnType<typeof moneyCells>[number]>;
    isGroup?: boolean;
  };
  const rows: Row[] = [];
  const totals = Array<bigint>(7).fill(0n);
  const summary = new Map<
    string,
    { party: string; account: string; amounts: bigint[] }
  >();
  for (const line of lines) {
    const amounts = Array<bigint>(7).fill(0n);
    const days = line.aged
      ? (Date.parse(through) - Date.parse(line.dueDate)) / 86_400_000
      : 0;
    amounts[line.aged ? bucket(days) : 5] = line.balance;
    amounts[6] = line.balance;
    amounts.forEach((value, index) => {
      totals[index] += value;
    });
    const party = line.party || 'No contact';
    if (view === 'Detail') {
      rows.push({
        cells: [
          textCell(party),
          textCell(line.account),
          textCell(
            line.referenceName,
            linkedRecord(line.referenceType, line.referenceName),
          ),
          textCell(line.postedDate),
          textCell(line.dueDate),
          ...moneyCells(amounts),
        ],
      });
    } else {
      const id = key(party, line.account);
      const group = summary.get(id) ?? {
        party,
        account: line.account,
        amounts: Array<bigint>(7).fill(0n),
      };
      amounts.forEach((value, index) => {
        group.amounts[index] += value;
      });
      summary.set(id, group);
    }
  }
  for (const group of summary.values())
    rows.push({
      cells: [
        textCell(group.party),
        textCell(group.account),
        ...moneyCells(group.amounts),
      ],
    });
  rows.push({
    isGroup: true,
    cells: [
      textCell('Ledger total'),
      ...Array.from({ length: columns.length - 8 }, () => textCell('')),
      ...moneyCells(totals),
    ],
  });
  return {
    name,
    title: agingTitles[name],
    generatedAt: now,
    filters: [
      { fieldname: 'asOf', label: 'As of', fieldtype: 'Date', required: true },
      {
        fieldname: 'view',
        label: 'View',
        fieldtype: 'Select',
        options: ['Detail', 'Summary'],
        required: true,
      },
    ],
    filterValues: { asOf, view },
    columns,
    rows,
    reconciliation: {
      ledgerTotal: usd(ledgerTotal),
      unallocated: usd(totals[5]),
      difference: usd(ledgerTotal - totals[6]),
    },
    notes: [
      'Invoices without a due date use their invoice date. Unallocated payments and journals remain visible. Books excludes voided entries from all report dates.',
    ],
  };
}
