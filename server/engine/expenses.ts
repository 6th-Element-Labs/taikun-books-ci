import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { Actor, AppError, date, normalizeGroups } from '../contracts';
import { attachEvidence, mailEvidence } from './evidence';
import { cents } from './bank-parse';
import { reusedMessagePrefix } from './rfc822';
import { type ReceiptFields } from './extract-receipt';

const fundingKinds = ['cash', 'card', 'ownerAdvance', 'employeePayable'] as const;
type FundingKind = (typeof fundingKinds)[number];
type FundingAccounts = Partial<Record<FundingKind, string | null>>;
type Account = { name: string; rootType: string; accountType: string | null; isGroup: number };

type DraftRow = {
  id: string;
  messageId: string;
  evidenceId: string;
  ownerUserId: string;
  status: string;
  documentKind: ReceiptFields['documentKind'] | null;
  invoiceNumber: string | null;
  dueDate: string | null;
  vendor: string;
  date: string;
  total: string;
  currency: string;
  tax: string;
  summary: string;
  paidWithHint: string;
  howPaid: string;
  funding: FundingKind | null;
  approval: string | null;
  suggestedAccount: string;
  confidence: number;
  duplicateOf: string;
  rejectReason: string;
  postedSchema: string;
  postedName: string;
  created: string;
  updated: string;
};

type Poster = {
  create(schema: string, data: Record<string, unknown>): Promise<{ name: string; version: string }>;
  submit(schema: string, name: string, version: string): Promise<void>;
};

function canReview(actor: Actor) {
  const groups = normalizeGroups(actor.groups, actor.role);
  return groups.includes('admin') || groups.includes('write');
}

function emailOf(from: string) {
  const wrapped = from.match(/<([^>]+)>/);
  const raw = (wrapped ? wrapped[1] : from).trim().toLowerCase();
  return raw.includes('@') ? raw : '';
}

function daysApart(left: string, right: string) {
  const start = Date.parse(left + 'T00:00:00Z');
  const end = Date.parse(right + 'T00:00:00Z');
  if (Number.isNaN(start) || Number.isNaN(end)) return 99;
  return Math.abs(start - end) / 86400000;
}

function eligibleFunding(account: Account, kind: FundingKind) {
  if (account.isGroup) return false;
  if (kind === 'cash') return account.rootType === 'Asset' && ['Bank', 'Cash'].includes(account.accountType || '');
  if (kind === 'ownerAdvance') return ['Liability', 'Equity'].includes(account.rootType);
  return account.rootType === 'Liability';
}

export async function expenseFunding(db: Knex, actor: Actor) {
  if (!canReview(actor)) throw new AppError(403, 'forbidden', 'Review access is required');
  const configured = await db('TBExpenseFunding').select('kind', 'account');
  const accounts = (await db('Account').where({ isGroup: 0 })
    .select('name', 'rootType', 'accountType', 'isGroup').orderBy('name')) as Account[];
  return { configured: Object.fromEntries(configured.map(({ kind, account }) => [kind, account])),
    eligible: Object.fromEntries(fundingKinds.map((kind) =>
      [kind, accounts.filter((account) => eligibleFunding(account, kind)).map((account) => account.name)])),
    categories: accounts.filter((account) => account.rootType === 'Expense').map((account) => account.name),
  };
}

export async function configureExpenseFunding(db: Knex, actor: Actor, payload: FundingAccounts) {
  for (const kind of fundingKinds) {
    const name = payload[kind];
    if (name === undefined) continue;
    if (name === null) {
      await db('TBExpenseFunding').where({ kind }).delete();
      continue;
    }
    const account = await db('Account').where({ name }).first() as Account | undefined;
    if (!account || !eligibleFunding(account, kind))
      throw new AppError(400, 'invalid_funding_account', 'Choose an eligible posting account for ' + kind);
    await db('TBExpenseFunding').insert({ kind, account: name }).onConflict('kind').merge();
  }
  return expenseFunding(db, actor);
}

function isClean(draft: DraftRow) {
  return (
    Boolean(draft.ownerUserId) &&
    draft.status === 'extracted' &&
    draftKind(draft) === 'receipt' &&
    !draft.duplicateOf &&
    draft.currency === 'USD' &&
    (draft.howPaid === 'personal' || draft.howPaid === 'company') &&
    Number(draft.confidence) >= 0.8 &&
    Boolean(draft.vendor && draft.date && draft.total && draft.suggestedAccount)
  );
}

function draftKind(row: DraftRow) {
  return row.documentKind || (row.postedSchema === 'JournalEntry' || ['personal', 'company'].includes(row.howPaid)
    ? 'receipt' : 'unknown');
}

function publicDraft(row: DraftRow) {
  return {
    id: row.id,
    messageId: row.messageId || '',
    intakeNote: row.messageId?.startsWith(reusedMessagePrefix)
      ? 'The sender reused an email Message-ID. Compare this original with any earlier invoice before approving.'
      : '',
    evidenceId: row.evidenceId || '',
    ownerUserId: row.ownerUserId || '',
    status: row.status,
    documentKind: draftKind(row),
    invoiceNumber: row.invoiceNumber || '',
    dueDate: row.dueDate || '',
    vendor: row.vendor || '',
    date: row.date || '',
    total: row.total || '',
    currency: row.currency || '',
    tax: row.tax || '',
    summary: row.summary || '',
    paidWithHint: row.paidWithHint || '',
    howPaid: row.howPaid || 'unknown',
    funding: row.funding ?? null,
    approval: row.approval ? JSON.parse(row.approval) : null,
    suggestedAccount: row.suggestedAccount || '',
    confidence: Number(row.confidence || 0),
    duplicateOf: row.duplicateOf || '',
    rejectReason: row.rejectReason || '',
    postedSchema: row.postedSchema || '',
    postedName: row.postedName || '',
    created: row.created,
    updated: row.updated,
  };
}

async function ownerFor(db: Knex, fromAddr: string) {
  const email = emailOf(fromAddr || '');
  if (!email) return '';
  const row = (await db('TBUser')
    .whereRaw("lower(ifnull(email, '')) = ?", [email])
    .first()) as { id: string; disabled?: number } | undefined;
  if (!row || row.disabled) return '';
  return row.id;
}

async function duplicateOf(db: Knex, fields: Pick<ReceiptFields, 'vendor' | 'date' | 'total'>, exceptId: string) {
  if (!fields.vendor || !fields.date || !fields.total) return '';
  const rows = (await db('TBExpenseDraft')
    .whereRaw('lower(vendor) = ?', [fields.vendor.toLowerCase()])
    .where({ total: fields.total })
    .whereNotIn('status', ['withdrawn', 'rejected'])) as DraftRow[];
  const hit = rows.find(
    (row) => row.id !== exceptId && row.date && daysApart(row.date, fields.date) <= 2,
  );
  return hit?.id || '';
}

function draftPatch(fields: ReceiptFields, duplicate: string) {
  return {
    status: duplicate ? 'duplicate' : fields.status,
    documentKind: fields.documentKind,
    invoiceNumber: fields.invoiceNumber,
    dueDate: fields.dueDate,
    vendor: fields.vendor,
    date: fields.date,
    total: fields.total,
    currency: fields.currency,
    tax: fields.tax,
    summary: fields.summary,
    paidWithHint: fields.paidWithHint,
    howPaid: fields.howPaid,
    suggestedAccount: fields.suggestedAccount,
    confidence: fields.confidence,
    duplicateOf: duplicate,
    updated: new Date().toISOString(),
  };
}

export async function applyExpenseExtraction(
  db: Knex,
  mail: { messageId: string; fromAddr: string },
  fields: ReceiptFields,
  expectedUpdated: string | null,
) {
  const existing = await db('TBExpenseDraft').where({ messageId: mail.messageId }).first() as DraftRow | undefined;
  if (existing && (existing.updated !== expectedUpdated ||
      ['posted', 'rejected', 'withdrawn'].includes(existing.status))) return false;
  const evidence = await mailEvidence(db, mail.messageId).orderBy('created').select('id').first();
  const duplicate = await duplicateOf(db, fields, existing?.id || '');
  const rule = fields.documentKind === 'bill' && fields.total && await db('TBBillRule')
    .whereRaw('lower(supplier) = lower(?)', [fields.vendor.trim()]).first();
  if (rule && cents(fields.total) <= cents(rule.maximum)) fields = { ...fields, suggestedAccount: rule.category };
  const patch = { ...draftPatch(fields, duplicate), evidenceId: evidence?.id || existing?.evidenceId || '' };
  if (mail.messageId.startsWith(reusedMessagePrefix) && !duplicate) patch.status = 'needs_fix';
  if (existing) {
    if (existing.funding) {
      patch.howPaid = existing.howPaid as ReceiptFields['howPaid'];
      patch.documentKind = 'receipt';
    }
    await db('TBExpenseDraft').where({ id: existing.id }).update(patch);
  } else {
    await db('TBExpenseDraft').insert({
      id: randomUUID(), messageId: mail.messageId,
      ownerUserId: await ownerFor(db, mail.fromAddr), ...patch,
      rejectReason: '', postedSchema: '', postedName: '', created: patch.updated,
    });
  }
  return true;
}

async function loadDraft(db: Knex, actor: Actor, id: string) {
  const row = (await db('TBExpenseDraft').where({ id }).first()) as DraftRow | undefined;
  if (!row) throw new AppError(404, 'not_found', 'No receipt exists with this id');
  if (!canReview(actor) && row.ownerUserId !== actor.id)
    throw new AppError(404, 'not_found', 'No receipt exists with this id');
  return row;
}

export async function listExpenseDrafts(
  db: Knex,
  actor: Actor,
  payload: { status?: string; openOnly?: boolean; limit: number; offset: number },
) {
  const query = db('TBExpenseDraft');
  if (!canReview(actor)) query.where({ ownerUserId: actor.id });
  if (payload.status) query.where({ status: payload.status });
  if (payload.openOnly) query.whereNotIn('status', ['posted', 'rejected', 'withdrawn']);
  const count = await query.clone().count({ count: '*' }).first();
  const records = (await query.clone()
    .orderByRaw("CASE status WHEN 'duplicate' THEN 0 WHEN 'needs_fix' THEN 1 WHEN 'extracted' THEN 2 ELSE 3 END")
    .orderBy('created', 'desc').orderBy('id')
    .limit(payload.limit).offset(payload.offset)) as DraftRow[];
  return { records: records.map(publicDraft), total: Number(count?.count || 0),
    limit: payload.limit, offset: payload.offset };
}

export async function getExpenseDraft(db: Knex, actor: Actor, id: string) {
  const row = await loadDraft(db, actor, id);
  const mail = await db('TBMailMessage').where({ messageId: row.messageId }).select('extractedText').first();
  const attachments = canReview(actor)
    ? await mailEvidence(db, row.messageId).select('id', 'filename').orderBy('filename') : [];
  const original = canReview(actor) && await db('TBMailIntake').where({ messageId: row.messageId })
    .whereNotNull('raw').select('messageId').first();
  return { ...publicDraft(row), sourceText: mail?.extractedText || '', attachments, originalAvailable: Boolean(original) };
}

export async function updateExpenseDraft(
  db: Knex,
  actor: Actor,
  payload: {
    id: string;
    vendor?: string;
    documentKind?: ReceiptFields['documentKind'];
    invoiceNumber?: string;
    dueDate?: string;
    date?: string;
    total?: string;
    summary?: string;
    suggestedAccount?: string;
    howPaid?: string;
    currency?: 'USD';
    tax?: string;
    funding?: FundingKind | null;
    expectedUpdated?: string;
  },
) {
  const row = await loadDraft(db, actor, payload.id);
  if (['posted', 'withdrawn', 'rejected'].includes(row.status))
    throw new AppError(409, 'immutable_record', 'A closed receipt cannot be edited');
  if (payload.expectedUpdated && payload.expectedUpdated !== row.updated)
    throw new AppError(409, 'stale_receipt', 'This receipt has changed. Refresh before editing');
  const next: Record<string, string | null> = { updated: new Date().toISOString() };
  for (const key of [
    'vendor', 'date', 'total', 'summary', 'suggestedAccount', 'howPaid', 'currency', 'tax', 'funding',
    'documentKind', 'invoiceNumber', 'dueDate',
  ] as const)
    if (payload[key] !== undefined) next[key] = payload[key]!;
  if (payload.funding)
    next.howPaid = ['cash', 'card'].includes(payload.funding) ? 'company' : 'personal';
  else if (payload.howPaid && payload.funding === undefined) next.funding = null;
  if (payload.documentKind === 'bill' || payload.documentKind === 'unknown') {
    next.funding = null;
    next.howPaid = 'unknown';
  } else if (!payload.documentKind && draftKind(row) !== 'bill' &&
      (payload.funding || payload.howPaid === 'personal' || payload.howPaid === 'company')) {
    next.documentKind = 'receipt';
  }
  const edited = { ...row, ...next } as DraftRow;
  next.duplicateOf = await duplicateOf(db, edited, row.id);
  next.status = next.duplicateOf ? 'duplicate' : 'needs_fix';
  await db('TBExpenseDraft').where({ id: row.id }).update(next);
  return publicDraft((await db('TBExpenseDraft').where({ id: row.id }).first()) as DraftRow);
}

export async function withdrawExpenseDraft(db: Knex, actor: Actor, id: string) {
  const row = await loadDraft(db, actor, id);
  if (row.status === 'posted')
    throw new AppError(409, 'immutable_record', 'A posted receipt cannot be withdrawn');
  await db('TBExpenseDraft')
    .where({ id: row.id })
    .update({ status: 'withdrawn', updated: new Date().toISOString() });
  return publicDraft((await db('TBExpenseDraft').where({ id: row.id }).first()) as DraftRow);
}

export async function rejectExpenseDraft(
  db: Knex,
  actor: Actor,
  payload: { id: string; reason: string },
) {
  if (!canReview(actor))
    throw new AppError(403, 'forbidden', 'Your role does not permit this operation');
  const row = await loadDraft(db, actor, payload.id);
  if (row.status === 'posted')
    throw new AppError(409, 'immutable_record', 'A posted receipt cannot be rejected');
  await db('TBExpenseDraft').where({ id: row.id }).update({
    status: 'rejected',
    rejectReason: payload.reason,
    updated: new Date().toISOString(),
  });
  return publicDraft((await db('TBExpenseDraft').where({ id: row.id }).first()) as DraftRow);
}

async function validateExpense(db: Knex, row: DraftRow) {
  if (!row.date || !row.vendor || !row.total || cents(row.total) <= 0n)
    throw new AppError(400, 'invalid_request', 'Enter the vendor, date, and a positive total');
  if (row.currency !== 'USD')
    throw new AppError(409, 'currency_unsupported', 'Confirm a USD total before posting');
  if (row.tax && !/^\d+\.\d{2}$/.test(row.tax))
    throw new AppError(400, 'invalid_request', 'Confirm the tax amount in dollars and cents');
  if (row.tax && cents(row.tax) > cents(row.total))
    throw new AppError(400, 'invalid_request', 'Tax exceeds the document total');
  if (!row.evidenceId && !await db('TBMailMessage').where({ messageId: row.messageId }).first())
    throw new AppError(409, 'missing_evidence', 'Attach the source document or retain its original message');
  const category = await db('Account').where({ name: row.suggestedAccount, rootType: 'Expense', isGroup: 0 }).first();
  if (!category)
    throw new AppError(400, 'invalid_request', 'Choose an expense posting account');
}

async function receiptProposal(db: Knex, row: DraftRow) {
  if (draftKind(row) !== 'receipt')
    throw new AppError(409, 'needs_review', 'Confirm whether this document has already been paid');
  await validateExpense(db, row);
  const funding = row.funding || ({ personal: 'ownerAdvance', company: 'cash' } as const)[row.howPaid as 'personal' | 'company'];
  if (!funding) throw new AppError(400, 'missing_funding', 'Choose how the receipt was paid');
  const configured = await db('TBExpenseFunding').where({ kind: funding }).first();
  const credit = configured && await db('Account').where({ name: configured.account }).first() as Account | undefined;
  if (!credit || !eligibleFunding(credit, funding))
    throw new AppError(409, 'missing_funding', 'Configure a posting account for ' + funding);
  const duplicates = [];
  const duplicate = await duplicateOf(db, row, row.id);
  if (duplicate) duplicates.push({ schema: 'Receipt', name: duplicate });
  const linked = row.evidenceId
    ? await db('TBEvidenceLink').where({ evidenceId: row.evidenceId }).whereIn('schema', ['JournalEntry', 'PurchaseInvoice', 'Payment']).select('schema', 'recordName')
    : [];
  for (const link of linked) {
    const doc = await db(link.schema).where({ name: link.recordName }).first();
    if (doc?.submitted && !doc.cancelled) duplicates.push({ schema: link.schema, name: link.recordName });
  }
  if (funding === 'cash' || funding === 'card') {
    const bankLines = await db('TBBankLine').where({ bankAccount: credit.name, amount: '-' + row.total })
      .whereRaw('lower(payee) = ?', [row.vendor.toLowerCase()]).whereIn('status', ['matched', 'added', 'cleared']);
    for (const line of bankLines.filter((item) => daysApart(item.date, row.date) <= 2))
      duplicates.push({ schema: 'BankLine', name: line.name });
  }
  const bills = await db('PurchaseInvoice').where({ submitted: 1 }).whereRaw('lower(party) = ?', [row.vendor.toLowerCase()]);
  for (const bill of bills.filter((item) => !item.cancelled && daysApart(String(item.date).slice(0, 10), row.date) <= 2)) {
    if (bill.grandTotal && cents(String(bill.grandTotal)) === cents(row.total))
      duplicates.push({ schema: 'PurchaseInvoice', name: bill.name });
  }
  return {
    funding, duplicates, expectedUpdated: row.updated, evidenceId: row.evidenceId, messageId: row.messageId,
    journal: {
      entryType: 'Journal Entry', date: row.date, userRemark: row.summary || row.vendor,
      accounts: [
        { account: row.suggestedAccount, debit: row.total, credit: '0' },
        { account: credit.name, debit: '0', credit: row.total },
      ],
    },
  };
}

function activeBills(db: Knex, supplier: string) {
  return db('PurchaseInvoice').where({ party: supplier }).where((query) =>
    query.where('cancelled', 0).orWhereNull('cancelled'));
}

async function billProposal(db: Knex, row: DraftRow) {
  await validateExpense(db, row);
  const supplier = row.vendor.trim();
  const invoiceNumber = row.invoiceNumber?.trim();
  const dueDate = row.dueDate;
  if (!supplier || !invoiceNumber || !dueDate || !date.safeParse(dueDate).success ||
      !date.safeParse(row.date).success || dueDate < row.date)
    throw new AppError(400, 'invalid_request', 'Enter the supplier, invoice number, and a due date on or after the invoice date');
  const parties = await db('Party').whereRaw('lower(trim(name)) = lower(?)', [supplier]);
  const party = parties.find((item) => item.name === supplier) || (parties.length === 1 ? parties[0] : undefined);
  if ((!party && parties.length) || (party && !['Supplier', 'Both'].includes(party.role)))
    throw new AppError(409, 'invalid_supplier', 'Use the exact name of a supplier in Books or create the supplier first');
  if (party?.currency && party.currency !== 'USD')
    throw new AppError(409, 'currency_unsupported', 'Choose a supplier with a USD account');
  const account = party?.defaultAccount || 'Accounts Payable';
  const payable = await db('Account').where({ name: account, accountType: 'Payable', isGroup: 0 }).first();
  if (!payable) throw new AppError(409, 'invalid_supplier', 'Set a payable account for this supplier');
  const name = party?.name || supplier;
  const sameNumber = await activeBills(db, name)
    .whereRaw('lower(trim(supplierInvoiceNumber)) = lower(?)', [invoiceNumber]).first();
  if (sameNumber)
    throw new AppError(409, 'duplicate_bill', 'That vendor invoice is already in Books as ' + sameNumber.name);

  const duplicates = [];
  const attached = mailEvidence(db, row.messageId).whereNot('mimeType', 'like', 'image/%').select('id');
  const linked = await db('TBEvidenceLink').whereIn('evidenceId', attached)
    .whereIn('schema', ['PurchaseInvoice', 'JournalEntry']).select('schema', 'recordName').distinct();
  for (const link of linked) {
    const doc = await db(link.schema).where({ name: link.recordName, submitted: 1 }).first();
    if (doc && !doc.cancelled) duplicates.push({ schema: link.schema, name: link.recordName });
  }
  const duplicate = await duplicateOf(db, row, row.id);
  if (duplicate) duplicates.push({ schema: 'Intake', name: duplicate });
  for (const existing of await activeBills(db, name).where({ submitted: 1 })) {
    if (!existing.returnAgainst && daysApart(String(existing.date).slice(0, 10), row.date) <= 2 &&
        existing.grandTotal && cents(String(existing.grandTotal)) === cents(row.total))
      duplicates.push({ schema: 'PurchaseInvoice', name: existing.name });
  }
  return {
    expectedUpdated: row.updated, evidenceId: row.evidenceId, messageId: row.messageId, duplicates,
    bill: { supplier: name, createSupplier: !party, account, invoiceNumber, date: row.date, dueDate,
      total: row.total, category: row.suggestedAccount, description: row.summary || name },
  };
}

async function billDocument(
  db: Knex,
  bill: Awaited<ReturnType<typeof billProposal>>['bill'],
  poster: Poster,
) {
  if (bill.createSupplier) await poster.create('Party', { name: bill.supplier, role: 'Supplier', defaultAccount: bill.account });
  // The ledger expects an item on each invoice line. Reuse one non-stock item per expense account.
  const suffix = createHash('sha256').update(bill.category).digest('hex').slice(0, 12);
  const item = 'Forwarded bill expense ' + suffix;
  const existing = await db('Item').where({ name: item }).first();
  if (!existing) {
    await poster.create('Item', {
      name: item, itemType: 'Service', for: 'Purchases', unit: 'Unit', expenseAccount: bill.category,
    });
  }
  const expense = await db('Item').where({ name: item }).first();
  if (!expense || expense.expenseAccount !== bill.category || expense.itemType !== 'Service' ||
      expense.for !== 'Purchases' || expense.trackItem || expense.tax)
    throw new AppError(409, 'invalid_bill_item', 'The forwarded bill item must use the selected expense account and have no default tax');
  return {
    party: bill.supplier, account: bill.account, date: bill.date, dueDate: bill.dueDate,
    supplierInvoiceNumber: bill.invoiceNumber,
    items: [{ item, description: bill.description, quantity: 1, rate: bill.total }],
  };
}

async function existingVendorInvoice(db: Knex, row: DraftRow) {
  if (!row.invoiceNumber?.trim() || !row.vendor.trim()) return;
  const matches = await db('PurchaseInvoice')
    .where({ submitted: 1 })
    .andWhere((query) => query.whereNull('cancelled').orWhere('cancelled', 0))
    .andWhere((query) => query.whereNull('returnAgainst').orWhere('returnAgainst', ''))
    .whereRaw('lower(trim(party)) = lower(?)', [row.vendor.trim()])
    .whereRaw('lower(trim(supplierInvoiceNumber)) = lower(?)', [row.invoiceNumber.trim()])
    .select('name', 'party', 'supplierInvoiceNumber').limit(2);
  if (matches.length > 1)
    throw new AppError(409, 'duplicate_bill', 'More than one Books bill has this vendor invoice number');
  return matches[0];
}

export async function linkExpenseToBill(
  db: Knex, actor: Actor, payload: { id: string; expectedUpdated: string; billName: string },
) {
  if (!canReview(actor) || actor.kind !== 'human')
    throw new AppError(403, 'forbidden', 'A bookkeeper must confirm the existing bill');
  const row = await loadDraft(db, actor, payload.id);
  if (['posted', 'rejected', 'withdrawn'].includes(row.status))
    throw new AppError(409, 'immutable_record', 'This document is closed');
  if (row.updated !== payload.expectedUpdated)
    throw new AppError(409, 'stale_receipt', 'The document changed after review');
  const bill = await existingVendorInvoice(db, row);
  if (!bill || bill.name !== payload.billName)
    throw new AppError(409, 'invalid_match', 'This vendor document no longer matches the selected bill');
  const files = await mailEvidence(db, row.messageId).select('id');
  for (const file of files)
    await attachEvidence(db, actor, { evidenceId: file.id, schema: 'PurchaseInvoice', recordName: bill.name });
  const now = new Date().toISOString();
  const approval = { reviewer: actor.id, kind: actor.kind, at: now, linkedExistingBill: bill.name };
  await db('TBExpenseDraft').where({ id: row.id }).update({
    status: 'posted', postedSchema: 'PurchaseInvoice', postedName: bill.name, updated: now, approval: JSON.stringify(approval),
  });
  return publicDraft((await db('TBExpenseDraft').where({ id: row.id }).first()) as DraftRow);
}

export async function previewExpenseDraft(db: Knex, actor: Actor, id: string) {
  if (!canReview(actor)) throw new AppError(403, 'forbidden', 'Review access is required');
  const row = await loadDraft(db, actor, id);
  const existingBill = draftKind(row) !== 'bill' && await existingVendorInvoice(db, row);
  if (existingBill) return { existingBill, expectedUpdated: row.updated };
  return draftKind(row) === 'bill' ? billProposal(db, row) : receiptProposal(db, row);
}

export async function acceptExpenseDraft(
  db: Knex,
  actor: Actor,
  payload: { id: string; expectedUpdated?: string; duplicateReason?: string },
  poster: Poster,
) {
  if (!canReview(actor))
    throw new AppError(403, 'forbidden', 'Your role does not permit this operation');
  const row = await loadDraft(db, actor, payload.id);
  if (row.status === 'posted') return publicDraft(row);
  if (row.status === 'rejected' || row.status === 'withdrawn')
    throw new AppError(409, 'invalid_state', 'This receipt is closed');
  if (payload.expectedUpdated && row.updated !== payload.expectedUpdated)
    throw new AppError(409, 'stale_receipt', 'This receipt changed after review');
  if (actor.kind === 'agent' && !isClean(row))
    throw new AppError(409, 'needs_review', 'This receipt needs a person to Accept');
  const bill = draftKind(row) === 'bill';
  if (bill && (actor.kind !== 'human' || !payload.expectedUpdated))
    throw new AppError(409, 'needs_review', 'A person must review the current bill and approve it');
  if (!bill && await existingVendorInvoice(db, row))
    throw new AppError(409, 'duplicate_bill', 'Attach this document to its existing bill before recording any payment');
  const proposal = bill ? await billProposal(db, row) : await receiptProposal(db, row);
  if (proposal.duplicates.length && (actor.kind !== 'human' || !payload.duplicateReason))
    throw new AppError(409, 'possible_duplicate', 'Review the possible duplicate and record why this is a separate expense');
  const now = new Date().toISOString();
  const approval = { reviewer: actor.id, kind: actor.kind, at: now, proposal, duplicateReason: payload.duplicateReason ?? null };
  await db('TBExpenseDraft').where({ id: row.id }).update({ approval: JSON.stringify(approval) });
  const schema = 'bill' in proposal ? 'PurchaseInvoice' : 'JournalEntry';
  const data = 'bill' in proposal ? await billDocument(db, proposal.bill, poster) : proposal.journal;
  const created = await poster.create(schema, data);
  await poster.submit(schema, created.name, created.version);
  const evidence = bill
    ? await mailEvidence(db, row.messageId).select('id')
    : row.evidenceId ? [{ id: row.evidenceId }] : [];
  for (const file of evidence)
    await attachEvidence(db, actor, { evidenceId: file.id, schema, recordName: created.name });
  await db('TBExpenseDraft').where({ id: row.id }).update({
    status: 'posted', postedSchema: schema, postedName: created.name,
    funding: 'funding' in proposal ? proposal.funding : null, updated: now,
  });
  return publicDraft((await db('TBExpenseDraft').where({ id: row.id }).first()) as DraftRow);
}

export async function billRules(db: Knex) {
  const [rules, suppliers] = await Promise.all([
    db('TBBillRule').orderBy('supplier'),
    db('Party').whereIn('role', ['Supplier', 'Both']).pluck('name').orderBy('name'),
  ]);
  return { rules, suppliers };
}

export async function saveBillRule(
  db: Knex, payload: { supplier: string; category: string; maximum: string; expectedUpdated: string | null },
) {
  const existing = await db('TBBillRule').where({ supplier: payload.supplier }).first();
  if ((existing?.updated || null) !== payload.expectedUpdated)
    throw new AppError(409, 'stale_rule', 'The approval rule changed. Refresh before saving.');
  if (cents(payload.maximum) === 0n) {
    await db('TBBillRule').where({ supplier: payload.supplier }).delete();
    return { supplier: payload.supplier, disabled: true };
  }
  const supplier = await db('Party').where({ name: payload.supplier }).whereIn('role', ['Supplier', 'Both']).first();
  const category = await db('Account').where({ name: payload.category, rootType: 'Expense', isGroup: 0 }).first();
  if (!supplier || !category)
    throw new AppError(400, 'invalid_rule', 'Choose an existing supplier and expense account');
  const { supplier: name, category: account, maximum } = payload;
  const result = { supplier: name, category: account, maximum, updated: new Date().toISOString() };
  await db('TBBillRule').insert(result).onConflict('supplier').merge();
  return result;
}

async function routineBill(
  db: Knex, draft: DraftRow,
) {
  if (draftKind(draft) !== 'bill' || draft.status !== 'extracted') return;
  const rule = await db('TBBillRule').whereRaw('lower(supplier) = lower(?)', [draft.vendor.trim()]).first();
  if (!rule || draft.suggestedAccount !== rule.category || cents(draft.total) > cents(rule.maximum)) return;
  const review = await billProposal(db, draft);
  if (review.bill.createSupplier || review.duplicates.length || review.bill.supplier !== rule.supplier) return;
  return {
    id: draft.id, expectedUpdated: draft.updated, ruleUpdated: rule.updated,
    supplier: rule.supplier, invoiceNumber: review.bill.invoiceNumber, total: review.bill.total, dueDate: review.bill.dueDate,
  };
}

export async function routineBillList(db: Knex, actor: Actor) {
  if (!canReview(actor)) throw new AppError(403, 'forbidden', 'Review access is required');
  const drafts = (await db('TBExpenseDraft as draft')
    .join('TBBillRule as rule', db.raw('lower(trim(draft.vendor))'), db.raw('lower(rule.supplier)'))
    .where({ 'draft.documentKind': 'bill', 'draft.status': 'extracted' })
    .orderBy('draft.dueDate').orderBy('draft.id').limit(50).select('draft.*')) as DraftRow[];
  const records = [];
  for (const draft of drafts) {
    try {
      const candidate = await routineBill(db, draft);
      if (candidate) records.push(candidate);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      // Exceptions stay in the ordinary review queue.
    }
  }
  return { records };
}

export async function approveRoutineBills(
  db: Knex, actor: Actor, selected: Array<{ id: string; expectedUpdated: string; ruleUpdated: string }>, poster: Poster,
) {
  if (!canReview(actor) || actor.kind !== 'human')
    throw new AppError(403, 'forbidden', 'A bookkeeper must approve the batch');
  if (new Set(selected.map(({ id }) => id)).size !== selected.length)
    throw new AppError(400, 'invalid_batch', 'Select each bill once');
  const records = [];
  for (const entry of selected) {
    const draft = await loadDraft(db, actor, entry.id);
    const candidate = await routineBill(db, draft);
    if (!candidate || entry.expectedUpdated !== candidate.expectedUpdated || entry.ruleUpdated !== candidate.ruleUpdated)
      throw new AppError(409, 'stale_batch', 'A selected bill or its rule changed. Review the batch again.');
    records.push(await acceptExpenseDraft(db, actor, entry, poster));
  }
  return { records };
}
