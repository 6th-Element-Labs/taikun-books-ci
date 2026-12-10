import { createHash, randomUUID } from 'node:crypto';
import { DateTime } from 'luxon';
import type { Knex } from 'knex';
import { Actor, AppError } from '../contracts';
import type { BankFeed, BankFeedBatch } from './plaid';
import { canonicalAmount, cents, fingerprint, fromCents, parseBankFile } from './bank-parse';

export type BankLineStatus = 'review' | 'matched' | 'added' | 'excluded' | 'cleared';

export type BankLineRow = {
  name: string;
  bankAccount: string;
  date: string;
  amount: string;
  payee: string;
  memo: string;
  sourceFingerprint: string;
  sourceLabel: string;
  raw: string;
  status: BankLineStatus;
  documentSchema: string | null;
  documentName: string | null;
  excludeReason: string | null;
  created: string;
  actor: string;
  feedSource: string | null;
  feedIssue: string | null;
};

export type BankPoster = {
  create: (
    schema: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string; version: string }>;
  submit: (schema: string, name: string, version: string) => Promise<void>;
};

const LIVE = ['matched', 'added', 'cleared'] as const;
const overlapReason = 'A transaction with the same date and amount is already in the other bank source.';
const removedReason = 'Plaid no longer reports this transaction.';

function invalid(code: string, message: string) {
  return new AppError(400, code, message);
}

async function requireBankLeaf(db: Knex, bankAccount: string) {
  const account = (await db('Account').where({ name: bankAccount }).first()) as
    | { accountType?: string; isGroup?: number | boolean }
    | undefined;
  if (!account || account.accountType !== 'Bank' || account.isGroup)
    throw invalid('invalid_bank', 'Bank account is not an admitted Bank leaf');
}

async function requireLine(db: Knex, name: string): Promise<BankLineRow> {
  const row = (await db('TBBankLine').where({ name }).first()) as BankLineRow | undefined;
  if (!row) throw new AppError(404, 'not_found', 'Bank line does not exist');
  return row;
}

function calendarDay(value: string) {
  return value.slice(0, 10);
}

function daysApart(left: string, right: string) {
  const a = DateTime.fromISO(calendarDay(left), { zone: 'utc' });
  const b = DateTime.fromISO(calendarDay(right), { zone: 'utc' });
  return Math.abs(a.diff(b, 'days').days);
}

async function bankMovement(
  db: Knex,
  schema: string,
  documentName: string,
  bankAccount: string,
) {
  const rows = (await db('AccountingLedgerEntry').where({
    account: bankAccount,
    referenceType: schema,
    referenceName: documentName,
  })) as Array<{ debit?: string; credit?: string; reverted?: unknown; reverts?: unknown }>;
  const live = rows.filter((row) => !row.reverted && !row.reverts);
  if (!live.length) return null;
  let net = 0n;
  for (const row of live) net += cents(String(row.debit || '0.00')) - cents(String(row.credit || '0.00'));
  return fromCents(net);
}

export async function importBankLines(
  db: Knex,
  actor: Actor,
  payload: {
    bankAccount: string;
    format: 'csv' | 'ofx';
    content: string;
    sourceLabel: string;
  },
) {
  await requireBankLeaf(db, payload.bankAccount);
  const parsed = parseBankFile(payload.format, payload.content);
  let inserted = 0;
  let replayed = 0;
  const lines: Array<{ name: string; status: BankLineStatus }> = [];
  const now = new Date().toISOString();
  for (const line of parsed) {
    const sourceFingerprint = fingerprint(payload.bankAccount, line);
    const existing = (await db('TBBankLine')
      .where({ sourceFingerprint })
      .first()) as BankLineRow | undefined;
    if (existing) {
      replayed += 1;
      lines.push({ name: existing.name, status: existing.status });
      continue;
    }
    const name = `BL-${sourceFingerprint.slice(0, 16)}`;
    const overlapping = await db('TBBankLine')
      .where({ bankAccount: payload.bankAccount, date: line.date, amount: line.amount })
      .whereNotNull('feedSource').whereNot('status', 'excluded').first('name');
    const status = overlapping ? 'excluded' : 'review';
    await db('TBBankLine').insert({
      name,
      bankAccount: payload.bankAccount,
      date: line.date,
      amount: line.amount,
      payee: line.payee,
      memo: line.memo,
      sourceFingerprint,
      sourceLabel: payload.sourceLabel,
      raw: line.raw,
      status,
      documentSchema: null,
      documentName: null,
      excludeReason: overlapping ? overlapReason : null,
      feedIssue: overlapping ? 'overlap' : null,
      created: now,
      actor: actor.id,
    });
    inserted += 1;
    lines.push({ name, status });
  }
  return { inserted, replayed, lines };
}

export async function applyBankFeed(
  db: Knex,
  actor: Actor,
  feed: BankFeed,
  batch: BankFeedBatch,
  trigger: 'automatic' | 'manual',
) {
  await requireBankLeaf(db, feed.bankAccount);
  const result = { added: 0, updated: 0, removed: 0, held: 0 };
  const now = new Date().toISOString();
  const identity = (id: string) => createHash('sha256')
    .update(JSON.stringify([feed.key, id])).digest('hex');

  for (const row of new Map(batch.transactions.map((row) => [row.transaction_id, row])).values()) {
    if (row.account_id !== feed.accountId || row.pending || row.amount === 0 || row.date < feed.startDate) continue;
    if (row.iso_currency_code !== 'USD')
      throw new AppError(409, 'bank_currency', 'The Plaid feed returned a non-USD transaction.');
    const sourceFingerprint = identity(row.transaction_id);
    const previous = await db('TBBankLine').where({ sourceFingerprint }).first() as BankLineRow | undefined;
    // Plaid uses positive amounts for money out. Books uses negative bank movements.
    const line = {
      date: row.date,
      amount: canonicalAmount(String(-row.amount)),
      payee: (row.merchant_name || row.name).slice(0, 160),
      memo: row.name.slice(0, 500),
    };
    if (previous && LIVE.some((status) => status === previous.status)) {
      if (previous.date !== line.date || previous.amount !== line.amount) {
        await db('TBBankLine').where({ name: previous.name }).update({ feedIssue: 'changed_after_posting' });
        result.held += 1;
      }
      continue;
    }
    const wasExcludedByReviewer = previous?.status === 'excluded' && !previous.feedIssue;
    const wasIncludedByReviewer = previous?.status === 'review' && previous.excludeReason &&
      previous.date === line.date && previous.amount === line.amount;
    const sameStatementLine = !wasExcludedByReviewer && !wasIncludedByReviewer &&
      await db('TBBankLine').where({
        bankAccount: feed.bankAccount, date: line.date, amount: line.amount,
      }).whereNull('feedSource').whereNot('status', 'excluded').first('name');
    const issue = sameStatementLine ? 'overlap' : null;
    const updates = {
      ...line,
      raw: JSON.stringify(line),
      status: sameStatementLine || wasExcludedByReviewer ? 'excluded' : 'review',
      feedIssue: issue,
      excludeReason: sameStatementLine ? overlapReason : (wasExcludedByReviewer || wasIncludedByReviewer ? previous?.excludeReason : null),
    };
    if (issue) result.held += 1;
    if (previous) {
      await db('TBBankLine').where({ name: previous.name }).update(updates);
      result.updated += 1;
    } else {
      await db('TBBankLine').insert({
        ...updates, name: `BL-${sourceFingerprint.slice(0, 16)}`, sourceFingerprint,
        bankAccount: feed.bankAccount, feedSource: feed.key, sourceLabel: feed.label,
        documentSchema: null, documentName: null, created: now, actor: actor.id,
      });
      if (!issue) result.added += 1;
    }
  }
  for (const id of new Set(batch.removed)) {
    const line = await db('TBBankLine').where({ sourceFingerprint: identity(id) }).first() as BankLineRow | undefined;
    if (!line) continue;
    if (LIVE.some((status) => status === line.status)) {
      await db('TBBankLine').where({ name: line.name }).update({ feedIssue: 'removed_after_posting' });
      result.held += 1;
    } else {
      await db('TBBankLine').where({ name: line.name }).update({
        status: 'excluded', excludeReason: removedReason, feedIssue: 'removed',
      });
      result.removed += 1;
    }
  }
  await db('TBBankFeedSync').insert({ source: feed.key, cursor: batch.cursor, syncedAt: now, trigger })
    .onConflict('source').merge();
  return result;
}

export async function listBankLines(
  db: Knex,
  payload: {
    status?: BankLineStatus;
    bankAccount?: string;
    feedIssues?: boolean;
    from?: string;
    to?: string;
    limit: number;
    offset: number;
  },
) {
  const query = db('TBBankLine');
  if (payload.status) query.where({ status: payload.status });
  if (payload.bankAccount) query.where({ bankAccount: payload.bankAccount });
  if (payload.feedIssues) query.whereIn('feedIssue', ['overlap', 'changed_after_posting', 'removed_after_posting']);
  if (payload.from) query.andWhere('date', '>=', payload.from);
  if (payload.to) query.andWhere('date', '<=', payload.to);
  const count = await query.clone().count({ count: '*' }).first();
  const records = await query
    .clone()
    .orderBy([
      { column: 'date', order: 'desc' },
      { column: 'name', order: 'desc' },
    ])
    .limit(payload.limit)
    .offset(payload.offset);
  return {
    records,
    total: Number(count?.count || 0),
    limit: payload.limit,
    offset: payload.offset,
  };
}

export async function bankImportStatus(db: Knex) {
  if (!(await db.schema.hasTable('TBBankLine')))
    return { importAdmitted: true, lastImportAt: null as string | null, reviewCount: 0 };
  const review = (await db('TBBankLine')
    .where({ status: 'review' })
    .count({ count: '*' })
    .first()) as { count?: number | string } | undefined;
  const last = (await db('TBBankLine').max({ created: 'created' }).first()) as
    | { created?: string | null }
    | undefined;
  return {
    importAdmitted: true,
    lastImportAt: last?.created || null,
    reviewCount: Number(review?.count || 0),
  };
}

export async function suggestBankLine(db: Knex, payload: { name: string }) {
  const line = await requireLine(db, payload.name);
  const from = DateTime.fromISO(line.date, { zone: 'utc' }).minus({ days: 3 }).toISODate();
  const to = DateTime.fromISO(line.date, { zone: 'utc' }).plus({ days: 3 }).toISODate();
  const candidates: Array<{
    schema: 'Payment' | 'JournalEntry';
    name: string;
    date: string;
    amount: string;
  }> = [];
  for (const schema of ['JournalEntry', 'Payment'] as const) {
    const docs = (await db(schema)
      .where('submitted', 1)
      .andWhere((builder) => builder.whereNull('cancelled').orWhere('cancelled', 0))
      .andWhere('date', '>=', from)
      .andWhere('date', '<', `${DateTime.fromISO(to!, { zone: 'utc' }).plus({ days: 1 }).toISODate()}`)) as Array<{
      name: string;
      date: string;
    }>;
    for (const doc of docs) {
      const linked = (await db('TBBankLine')
        .where({ documentSchema: schema, documentName: doc.name })
        .whereIn('status', LIVE)
        .first()) as BankLineRow | undefined;
      if (linked) continue;
      const movement = await bankMovement(db, schema, doc.name, line.bankAccount);
      if (movement !== line.amount) continue;
      candidates.push({
        schema,
        name: doc.name,
        date: calendarDay(doc.date),
        amount: movement,
      });
    }
  }
  return { candidates };
}

export async function matchBankLine(
  db: Knex,
  payload: {
    name: string;
    schema: 'Payment' | 'JournalEntry';
    documentName: string;
    reason?: string;
  },
) {
  const line = await requireLine(db, payload.name);
  if (line.status !== 'review')
    throw invalid('invalid_state', 'Only a For Review line can be matched');
  const doc = (await db(payload.schema).where({ name: payload.documentName }).first()) as
    | { name: string; date: string; submitted?: number; cancelled?: number }
    | undefined;
  if (!doc || !doc.submitted || doc.cancelled)
    throw invalid('invalid_state', 'Match needs a submitted Payment or Journal');
  const movement = await bankMovement(db, payload.schema, payload.documentName, line.bankAccount);
  if (movement !== line.amount)
    throw invalid('invalid_match', 'Document amount does not match the bank line');
  if (daysApart(doc.date, line.date) > 3 && !payload.reason)
    throw invalid('invalid_match', 'Document date is more than 3 days from the bank date');
  const taken = (await db('TBBankLine')
    .where({ documentSchema: payload.schema, documentName: payload.documentName })
    .whereIn('status', LIVE)
    .first()) as BankLineRow | undefined;
  if (taken) throw invalid('invalid_match', 'That document is already matched');
  await db('TBBankLine').where({ name: line.name }).update({
    status: 'matched',
    documentSchema: payload.schema,
    documentName: payload.documentName,
    excludeReason: null,
  });
  return {
    status: 'matched' as const,
    documentSchema: payload.schema,
    documentName: payload.documentName,
  };
}

function payableBills(db: Knex, line: BankLineRow) {
  return db('PurchaseInvoice').where({ submitted: 1, currency: 'USD' })
    .andWhere((query) => query.whereNull('cancelled').orWhere('cancelled', 0))
    .andWhere((query) => query.whereNull('returnAgainst').orWhere('returnAgainst', ''))
    .where('date', '<', DateTime.fromISO(line.date).plus({ days: 1 }).toISODate()!)
    .whereRaw('CAST(outstandingAmount AS REAL) > 0');
}

export async function bankBillCandidates(db: Knex, payload: { name: string; search?: string }) {
  const line = await requireLine(db, payload.name);
  if (line.status !== 'review' || cents(line.amount) >= 0n) return [];
  const query = payableBills(db, line);
  if (payload.search) {
    const search = '%' + payload.search.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%';
    query.andWhere((part) => {
      for (const field of ['party', 'supplierInvoiceNumber', 'name'])
        part.orWhereRaw("lower(??) like ? escape '\\'", [field, search]);
    });
  }
  // Apply the exact-cent test after SQL narrows the indexed working set.
  const rows = await query.whereRaw('CAST(outstandingAmount AS REAL) >= ?', [line.amount.slice(1)])
    .orderByRaw('CASE WHEN lower(party) = lower(?) THEN 0 ELSE 1 END', [line.payee])
    .orderBy('dueDate').orderBy('name').limit(50)
    .select('name', 'party', 'date', 'dueDate', 'supplierInvoiceNumber', 'outstandingAmount');
  return rows.filter((bill) => cents(String(bill.outstandingAmount)) >= -cents(line.amount));
}

export async function applyBankBill(
  db: Knex,
  payload: { name: string; billName: string },
  poster: BankPoster,
) {
  const line = await requireLine(db, payload.name);
  if (line.status !== 'review' || cents(line.amount) >= 0n)
    throw invalid('invalid_bank_bill', 'Choose a withdrawal in For Review');
  await requireBankLeaf(db, line.bankAccount);
  const bill = await payableBills(db, line).where({ name: payload.billName }).first();
  if (!bill) throw invalid('invalid_bank_bill', 'Choose a posted USD bill with an open balance dated on or before the withdrawal');
  const amount = -cents(line.amount);
  const previous = await db('Payment as payment').join('PaymentFor as allocation', 'allocation.parent', 'payment.name')
    .where({
      'allocation.referenceType': 'PurchaseInvoice', 'allocation.referenceName': bill.name,
      'payment.account': line.bankAccount, 'payment.paymentType': 'Pay',
    })
    .andWhere((query) => query.whereNull('payment.cancelled').orWhere('payment.cancelled', 0))
    .select('payment.name', 'payment.date', 'payment.amount', 'payment.submitted');
  const candidates = [];
  for (const payment of previous) {
    if (cents(String(payment.amount || '0')) !== amount || daysApart(payment.date, line.date) > 3) continue;
    const linked = await db('TBBankLine').where({ documentSchema: 'Payment', documentName: payment.name })
      .whereIn('status', LIVE).first();
    if (!linked) candidates.push(payment);
  }
  if (candidates.length === 1 && candidates[0].submitted)
    return matchBankLine(db, { name: line.name, schema: 'Payment', documentName: candidates[0].name });
  if (candidates.length)
    throw invalid('possible_duplicate_payment', 'Review the existing payments for this bill before matching');
  if (amount > cents(String(bill.outstandingAmount)))
    throw invalid('invalid_bank_bill', 'The withdrawal exceeds the bill balance');
  const value = fromCents(amount);
  const payment = await poster.create('Payment', {
    party: bill.party, date: line.date, paymentType: 'Pay', paymentMethod: 'Transfer', amount: value,
    clearanceDate: line.date, referenceDate: line.date, referenceId: line.name,
    account: line.bankAccount, paymentAccount: bill.account,
    for: [{ referenceType: 'PurchaseInvoice', referenceName: bill.name, amount: value }],
  });
  await poster.submit('Payment', payment.name, payment.version);
  return matchBankLine(db, { name: line.name, schema: 'Payment', documentName: payment.name });
}

export async function excludeBankLine(
  db: Knex,
  payload: { name: string; reason: string },
) {
  const line = await requireLine(db, payload.name);
  if (line.status !== 'review')
    throw invalid('invalid_state', 'Only a For Review line can be excluded');
  await db('TBBankLine').where({ name: line.name }).update({
    status: 'excluded',
    excludeReason: payload.reason,
  });
  return { status: 'excluded' as const };
}

export async function includeBankLine(db: Knex, payload: { name: string; reason: string }) {
  const line = await requireLine(db, payload.name);
  if (line.status !== 'excluded' || (line.feedIssue && line.feedIssue !== 'overlap'))
    throw invalid('invalid_state', 'This bank line cannot be returned to For Review');
  await db('TBBankLine').where({ name: line.name }).update({
    status: 'review',
    excludeReason: payload.reason,
    feedIssue: null,
  });
  return { status: 'review' as const };
}

async function postJournal(
  poster: BankPoster,
  date: string,
  debit: [string, string],
  credit: [string, string],
  remark: string,
) {
  const created = await poster.create('JournalEntry', {
    entryType: 'Journal Entry',
    date,
    userRemark: remark,
    accounts: [
      { account: debit[0], debit: debit[1], credit: '0' },
      { account: credit[0], debit: '0', credit: credit[1] },
    ],
  });
  await poster.submit('JournalEntry', created.name, created.version);
  return created;
}

export async function addBankLine(
  db: Knex,
  actor: Actor,
  payload: {
    name?: string;
    kind: 'journal' | 'payment';
    funding?: 'owner';
    categoryAccount?: string;
    otherBankAccount?: string;
    party?: string;
    paymentType?: 'Pay' | 'Receive';
    amount?: string;
    date?: string;
    payee?: string;
  },
  poster: BankPoster,
) {
  if (payload.funding === 'owner') {
    if (payload.name) throw invalid('invalid_request', 'Owner-paid company cost has no bank line');
    if (payload.kind !== 'journal' || !payload.categoryAccount || !payload.amount || !payload.date)
      throw invalid(
        'invalid_request',
        'Owner-paid company cost needs a journal, category, amount and date',
      );
    let signed: string;
    try {
      signed = canonicalAmount(payload.amount);
    } catch {
      throw invalid(
        'invalid_request',
        'Owner-paid amount must be a non-zero two-decimal value',
      );
    }
    const amount = fromCents(cents(signed) < 0n ? -cents(signed) : cents(signed));
    const created = await postJournal(
      poster,
      payload.date,
      [payload.categoryAccount, amount],
      ['Owner Contributions', amount],
      payload.payee || 'Owner-paid company cost',
    );
    return {
      status: 'added' as const,
      documentSchema: 'JournalEntry',
      documentName: created.name,
      funding: 'owner' as const,
    };
  }
  if (!payload.name) throw invalid('invalid_request', 'Bank Add needs a For Review line');
  const line = await requireLine(db, payload.name);
  if (line.status !== 'review')
    throw invalid('invalid_state', 'Only a For Review line can be added');
  const abs = fromCents(cents(line.amount) < 0n ? -cents(line.amount) : cents(line.amount));
  const moneyOut = cents(line.amount) < 0n;
  let schema: 'JournalEntry' | 'Payment';
  let documentName: string;
  if (payload.kind === 'payment') {
    if (!payload.party || !payload.paymentType)
      throw invalid('invalid_request', 'Payment Add needs a party and paymentType');
    const created = await poster.create('Payment', {
      party: payload.party,
      date: line.date,
      paymentType: payload.paymentType,
      paymentMethod: 'Transfer',
      amount: abs,
      account:
        payload.paymentType === 'Receive' ? 'Accounts Receivable' : line.bankAccount,
      paymentAccount:
        payload.paymentType === 'Receive' ? line.bankAccount : 'Accounts Payable',
    });
    await poster.submit('Payment', created.name, created.version);
    schema = 'Payment';
    documentName = created.name;
  } else if (payload.otherBankAccount) {
    await requireBankLeaf(db, payload.otherBankAccount);
    const dest = payload.otherBankAccount;
    const created = moneyOut
      ? await postJournal(
          poster,
          line.date,
          [dest, abs],
          [line.bankAccount, abs],
          line.payee || 'Bank transfer',
        )
      : await postJournal(
          poster,
          line.date,
          [line.bankAccount, abs],
          [dest, abs],
          line.payee || 'Bank transfer',
        );
    schema = 'JournalEntry';
    documentName = created.name;
  } else {
    if (!payload.categoryAccount)
      throw invalid('invalid_request', 'Journal Add needs a category account');
    const created = moneyOut
      ? await postJournal(
          poster,
          line.date,
          [payload.categoryAccount, abs],
          [line.bankAccount, abs],
          line.payee || line.memo || 'Bank Add',
        )
      : await postJournal(
          poster,
          line.date,
          [line.bankAccount, abs],
          [payload.categoryAccount, abs],
          line.payee || line.memo || 'Bank Add',
        );
    schema = 'JournalEntry';
    documentName = created.name;
  }
  await db('TBBankLine').where({ name: line.name }).update({
    status: 'added',
    documentSchema: schema,
    documentName,
    excludeReason: null,
  });
  return { status: 'added' as const, documentSchema: schema, documentName };
}

export async function checkBankCancellation(db: Knex, schema: string, documentName: string) {
  const cleared = await db('TBBankLine')
    .where({ documentSchema: schema, documentName, status: 'cleared' })
    .first();
  if (cleared)
    throw new AppError(409, 'reconciled_document', 'Post a dated correction for a reconciled document');
}

export async function resetBankLineAfterCancel(
  db: Knex,
  schema: string,
  documentName: string,
) {
  await db('TBBankLine')
    .where({ documentSchema: schema, documentName })
    .whereIn('status', ['matched', 'added'])
    .update({
      status: db.raw("CASE WHEN ?? IN (?, ?) THEN ? ELSE ? END",
        ['feedIssue', 'changed_after_posting', 'removed_after_posting', 'excluded', 'review']),
      documentSchema: null, documentName: null,
    });
}

type Statement = {
  name: string;
  statementDate: string;
  endingBalance: string;
  evidence: string | null;
};

async function latestStatement(db: Knex, bankAccount: string, through?: string) {
  const query = db('TBBankReconcile').where({ bankAccount });
  if (through) query.andWhere('statementDate', '<=', through);
  return (await query.orderBy('statementDate', 'desc').orderBy('created', 'desc').first()) as
    | Statement
    | undefined;
}

async function ledgerAt(db: Knex, bankAccount: string, through: string) {
  const entries = (await db('AccountingLedgerEntry')
    .where({ account: bankAccount, reverted: 0 })
    .whereRaw('substr(date, 1, 10) <= ?', [through])
    .orderBy('date')
    .orderBy('name')
    .select('name', 'date', 'debit', 'credit', 'referenceType', 'referenceName')) as Array<{
      name: string;
      date: string;
      debit: string | null;
      credit: string | null;
      referenceType: string | null;
      referenceName: string | null;
    }>;
  return entries.map(({ debit, credit, ...entry }) => ({
    ...entry,
    date: calendarDay(entry.date),
    movement: cents(debit || '0.00') - cents(credit || '0.00'),
  }));
}

export async function reconcileBank(
  db: Knex,
  actor: Actor,
  payload: {
    bankAccount: string;
    statementDate: string;
    statementReference?: string;
    openingDate?: string;
    openingBalance?: string;
    currency?: 'USD';
    endingBalance: string;
    names: string[];
    allMatched?: boolean;
  },
) {
  const { bankAccount, statementDate } = payload;
  await requireBankLeaf(db, bankAccount);
  const last = await latestStatement(db, bankAccount);
  if (last && last.statementDate >= statementDate)
    throw invalid('invalid_reconcile', 'Statement date must be after the last approved statement');
  if ((payload.openingDate || payload.openingBalance) && last)
    throw invalid('invalid_reconcile', 'Use the previous statement balance for later reconciliations');
  if (Boolean(payload.openingDate) !== Boolean(payload.openingBalance))
    throw invalid('invalid_reconcile', 'Enter both the opening date and opening balance');

  const lines = (await db('TBBankLine')
    .where({ bankAccount })
    .where('date', '<=', statementDate)
    .orderBy('date')
    .orderBy('name')) as BankLineRow[];
  const names = payload.allMatched
    ? lines.filter(({ status }) => status === 'matched' || status === 'added').map(({ name }) => name)
    : payload.names;
  const selected = new Set(names);
  if (selected.size !== names.length)
    throw invalid('invalid_reconcile', 'Reconcile line names must be unique');
  const available = new Map(lines.map((line) => [line.name, line]));
  const chosen: BankLineRow[] = [];
  let movement = 0n;
  const matchedDocuments = new Set<string>();
  for (const name of selected) {
    const line = available.get(name);
    if (!line)
      throw invalid('invalid_reconcile', 'Select a bank line for this account dated on or before the statement date');
    if (line.status !== 'matched' && line.status !== 'added')
      throw invalid('invalid_reconcile', 'Only matched or added lines can be cleared');
    if (last && line.date <= last.statementDate)
      throw invalid('invalid_reconcile', 'The bank line belongs to a prior statement');
    if (line.documentSchema !== 'Payment' && line.documentSchema !== 'JournalEntry')
      throw invalid('invalid_reconcile', 'Each cleared line needs a posted Payment or Journal');
    const reference = JSON.stringify([line.documentSchema, line.documentName]);
    if (matchedDocuments.has(reference))
      throw invalid('invalid_reconcile', 'A document cannot clear twice on the same statement');
    matchedDocuments.add(reference);
    const document = await db(line.documentSchema).where({ name: line.documentName }).first();
    if (!document?.submitted || document.cancelled || calendarDay(document.date) > statementDate ||
        (await bankMovement(db, line.documentSchema, document.name, bankAccount)) !== line.amount)
      throw invalid('invalid_reconcile', 'The linked posting must be live, agree to the amount, and fall within the statement cutoff');
    chosen.push(line);
    movement += cents(line.amount);
  }
  if (lines.some((line) => !selected.has(line.name) && ['review', 'matched', 'added'].includes(line.status)))
    throw invalid('invalid_reconcile', 'Resolve all imported lines through the statement cutoff before reconciling');

  const sources = [...new Set(chosen.map((line) => line.sourceLabel))].sort();
  if (!sources.length && !payload.statementReference)
    throw invalid('invalid_reconcile', 'Enter a statement reference for a statement with no imported lines');
  const ledger = await ledgerAt(db, bankAccount, statementDate);
  const earliest = chosen[0] && chosen.reduce((date, line) => line.date < date ? line.date : date, chosen[0].date);
  const openingDate = payload.openingDate || (earliest
    ? DateTime.fromISO(earliest, { zone: 'utc' }).minus({ days: 1 }).toISODate()!
    : statementDate);
  let beginning = last ? cents(last.endingBalance) : 0n;
  if (!last) {
    const openingLedger = ledger
      .filter((entry) => entry.date <= openingDate)
      .reduce((sum, entry) => sum + entry.movement, 0n);
    if (payload.openingBalance) {
      beginning = cents(payload.openingBalance);
      if (!payload.statementReference || (earliest ? openingDate >= earliest : openingDate > statementDate) ||
          openingLedger !== beginning)
        throw invalid('invalid_reconcile', 'First statement opening must match the ledger on the opening date and have a statement reference');
    } else if (openingLedger !== 0n) {
      throw invalid('invalid_reconcile', 'Enter the verified first statement opening balance and date');
    }
  }

  const ending = cents(payload.endingBalance);
  if (beginning + movement !== ending)
    throw invalid('invalid_reconcile', 'Statement difference must be 0.00');
  for (const line of lines.filter((row) => row.status === 'cleared'))
    matchedDocuments.add(JSON.stringify([line.documentSchema, line.documentName]));
  const priorEvidence = last?.evidence ? JSON.parse(last.evidence) as { openingDate: string } : undefined;
  const coverageAfter = priorEvidence?.openingDate || (last ? last.statementDate : openingDate);
  const outstanding = ledger
    .filter((entry) => entry.date > coverageAfter &&
      !matchedDocuments.has(JSON.stringify([entry.referenceType, entry.referenceName])))
    .map(({ movement: amount, ...entry }) => ({ ...entry, amount: fromCents(amount) }));
  const ledgerBalance = ledger.reduce((sum, entry) => sum + entry.movement, 0n);
  const outstandingTotal = outstanding.reduce((sum, entry) => sum + cents(entry.amount), 0n);
  if (ledgerBalance !== ending + outstandingTotal)
    throw invalid('invalid_reconcile', 'The adjusted statement must also agree to the ledger through the cutoff');
  const evidence = {
    statementReference: payload.statementReference ?? null,
    openingDate: coverageAfter,
    currency: payload.currency ?? 'USD',
    sources,
    excluded: lines.filter((line) => line.status === 'excluded').map((line) => ({
      name: line.name, reason: line.excludeReason,
    })),
    outstanding,
    outstandingTotal: fromCents(outstandingTotal),
    ledgerBalance: fromCents(ledgerBalance),
    ledgerFingerprint: ledgerFingerprint(ledger),
    approvedBy: actor.id,
    approverKind: actor.kind,
  };
  const now = new Date().toISOString();
  const name = `BR-${randomUUID()}`;
  await db('TBBankReconcile').insert({
    name, bankAccount, statementDate,
    beginningBalance: fromCents(beginning),
    endingBalance: fromCents(ending),
    lineNames: JSON.stringify(names),
    actor: actor.id, created: now, evidence: JSON.stringify(evidence),
  });
  if (names.length)
    await db('TBBankLine').where({ bankAccount }).where('date', '<=', statementDate)
      .modify((query) => {
        if (!payload.allMatched) query.whereIn('name', names);
        else query.whereIn('status', ['matched', 'added']);
      }).update({ status: 'cleared' });
  return { name, status: 'cleared' as const, beginningBalance: fromCents(beginning), endingBalance: fromCents(ending), ...evidence };
}

function ledgerFingerprint(entries: Awaited<ReturnType<typeof ledgerAt>>) {
  return createHash('sha256')
    .update(JSON.stringify(entries.map(({ movement, ...row }) => ({ ...row, amount: fromCents(movement) }))))
    .digest('hex');
}

export async function listReconciliations(db: Knex, payload: { bankAccount?: string; limit: number }) {
  const query = db('TBBankReconcile').orderBy('statementDate', 'desc').orderBy('created', 'desc');
  if (payload.bankAccount) query.where({ bankAccount: payload.bankAccount });
  return (await query.limit(payload.limit)).map(({ evidence, lineNames, ...row }) => ({
    ...row,
    lines: JSON.parse(lineNames),
    evidence: evidence ? JSON.parse(evidence) : null,
  }));
}

export async function checkBankClose(db: Knex, actor: Actor, through: string, exception?: string) {
  const banks = (await db('Account').where({ accountType: 'Bank', isGroup: 0 }).select('name')) as Array<{ name: string }>;
  const issues: Array<{ bankAccount: string; reason: string }> = [];
  const statements: Array<{ bankAccount: string; statement: string }> = [];
  for (const { name: bankAccount } of banks) {
    const pending = await db('TBBankLine')
      .where({ bankAccount }).where('date', '<=', through)
      .whereIn('status', ['review', 'matched', 'added']).first();
    const statement = await latestStatement(db, bankAccount, through);
    const ledger = await ledgerAt(db, bankAccount, through);
    const hasMovement = ledger.some((entry) => entry.movement !== 0n);
    if (pending) issues.push({ bankAccount, reason: 'Imported statement lines still require review or clearing' });
    if (!hasMovement && !statement) continue;
    if (!statement?.evidence || statement.statementDate !== through) {
      issues.push({ bankAccount, reason: 'An approved reconciliation through the closing date is required' });
      continue;
    }
    const evidence = JSON.parse(statement.evidence) as { ledgerFingerprint: string };
    if (ledgerFingerprint(ledger) !== evidence.ledgerFingerprint)
      issues.push({ bankAccount, reason: 'The ledger changed after reconciliation' });
    else statements.push({ bankAccount, statement: statement.name });
  }
  if (issues.length && (!exception || actor.kind !== 'human'))
    throw new AppError(409, 'bank_close_incomplete', `${issues[0].bankAccount}: ${issues[0].reason}`);
  return { statements, issues, ...(issues.length ? { exception, approvedBy: actor.id } : {}) };
}
