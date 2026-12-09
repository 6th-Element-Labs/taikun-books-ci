import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Actor, AccountingEngine } from '../contracts';
import { createEngine } from '../engine.cjs';

const admin: Actor = { id: 'owner', role: 'admin', kind: 'human', companyId: 'taikun' };
const reader: Actor = { ...admin, id: 'fixture-reader', role: 'reader' };

async function inBook(run: (engine: AccountingEngine) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-close-gaps-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', {
      companyName: 'Accounting Pilot',
      fullname: 'Pilot Owner',
      email: 'pilot@example.com',
      bankName: 'Test Bank',
      fiscalYearStart: '2026-01-01',
      fiscalYearEnd: '2026-12-31',
      idempotencyKey: 'pilot-setup',
    });
    await run(engine);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
}

type Document = { name: string; version: string; status: string };
type DocumentWrite = { result: Document };
async function create(
  engine: AccountingEngine,
  schema: string,
  data: object,
  key: string,
) {
  return (
    (await engine.call(admin, 'document.create', {
      schema,
      data,
      idempotencyKey: key,
    })) as DocumentWrite
  ).result;
}
async function submit(
  engine: AccountingEngine,
  schema: string,
  draft: Document,
  key: string,
) {
  return (
    (await engine.call(admin, 'document.submit', {
      schema,
      name: draft.name,
      expectedVersion: draft.version,
      idempotencyKey: key,
    })) as DocumentWrite
  ).result;
}

test('mapped opening trial balance requires approval, posts once, and ties to the aging ledger', () =>
  inBook(async (engine) => {
    const content = [
      'sourceAccount,account,debit,credit',
      'Operating cash,Test Bank,900.25,',
      'Legacy receivables,Accounts Receivable,99.75,',
      'Opening equity,Capital Stock,,1000',
    ].join('\n');
    const input = {
      date: '2026-01-01',
      sourceLabel: 'Year start trial balance.csv',
      content,
    };
    const bad = (await engine.call(admin, 'migration.opening.preview', {
      ...input,
      content: content.replace('Test Bank', 'Unknown Bank').replace(',1000', ',1001'),
    })) as { canPost: boolean; issues: string[] };
    assert.equal(bad.canPost, false);
    assert.equal(bad.issues.length, 2);
    const preview = (await engine.call(admin, 'migration.opening.preview', input)) as {
      digest: string;
      canPost: boolean;
      warnings: string[];
      debit: string;
      credit: string;
    };
    assert.equal(preview.canPost, true);
    assert.equal(preview.warnings.length, 1);
    assert.equal(preview.debit, '1000.00');
    assert.equal(preview.credit, '1000.00');
    const request = {
      ...input,
      previewDigest: preview.digest,
      idempotencyKey: 'pilot-opening',
    };
    await assert.rejects(
      () =>
        engine.call(admin, 'migration.opening.post', {
          ...request,
          date: '2026-01-02',
        }),
      /preview the current/i,
    );
    const posted = await engine.call(admin, 'migration.opening.post', request);
    assert.deepEqual(
      await engine.call(admin, 'migration.opening.post', request),
      posted,
    );
    await assert.rejects(
      () =>
        engine.call(admin, 'migration.opening.post', {
          ...request,
          idempotencyKey: 'pilot-open-duplicate',
        }),
      /only before the first ledger entry/i,
    );
    const aging = (await engine.call(reader, 'report.run', {
      report: 'AgedReceivables',
      filters: { view: 'Summary', asOf: '2026-01-31' },
    })) as { reconciliation: object };
    assert.deepEqual(aging.reconciliation, {
      ledgerTotal: '99.75',
      unallocated: '99.75',
      difference: '0.00',
    });
    const entries = (await engine.call(reader, 'document.list', {
      schema: 'JournalEntry',
    })) as { total: number };
    assert.equal(entries.total, 1);
  }));

test('aging ties to posted receivables and payables by cutoff and protects linked payments from cancellation', () =>
  inBook(async (engine) => {
    await create(
      engine,
      'Party',
      { name: 'Pilot Buyer', role: 'Customer' },
      'buyer-party',
    );
    await create(
      engine,
      'Party',
      { name: 'Pilot Vendor', role: 'Supplier' },
      'vendor-party',
    );
    await create(
      engine,
      'Item',
      {
        name: 'Pilot Service',
        itemType: 'Service',
        for: 'Both',
        unit: 'Unit',
        rate: '100.00',
      },
      'pilot-item',
    );
    const sales = await create(
      engine,
      'SalesInvoice',
      {
        party: 'Pilot Buyer',
        account: 'Accounts Receivable',
        date: '2026-01-05',
        dueDate: '2026-01-31',
        items: [{ item: 'Pilot Service', rate: '100.00', quantity: 1 }],
      },
      'pilot-sales-draft',
    );
    const purchase = await create(
      engine,
      'PurchaseInvoice',
      {
        party: 'Pilot Vendor',
        account: 'Accounts Payable',
        date: '2026-01-07',
        items: [{ item: 'Pilot Service', rate: '125.00', quantity: 1 }],
      },
      'pilot-bill-draft',
    );
    const data = {
      party: 'Pilot Buyer',
      date: '2026-03-05',
      paymentType: 'Receive',
      account: 'Accounts Receivable',
      paymentAccount: 'Test Bank',
      amount: '100.00',
      paymentMethod: 'Cash',
      for: [
        { referenceType: 'SalesInvoice', referenceName: sales.name, amount: '100.00' },
      ],
    };
    const draftPayment = await create(engine, 'Payment', data, 'pilot-payment-draft');
    await assert.rejects(
      () => submit(engine, 'Payment', draftPayment, 'draft-invoice-payment'),
      /active posted invoice/,
    );
    await submit(engine, 'SalesInvoice', sales, 'pilot-sales-post');
    await submit(engine, 'PurchaseInvoice', purchase, 'pilot-bill-post');
    const paid = await submit(engine, 'Payment', draftPayment, 'pilot-payment-post');
    const get = async (report: string, asOf: string) =>
      (await engine.call(reader, 'report.run', { report, filters: { asOf } })) as {
        rows: Array<{ cells: Array<{ value: string; record?: { name: string } }> }>;
        reconciliation: {
          ledgerTotal: string;
          unallocated: string;
          difference: string;
        };
      };
    const feb = await get('AgedReceivables', '2026-02-15');
    assert.deepEqual(feb.reconciliation, {
      ledgerTotal: '100.00',
      unallocated: '0.00',
      difference: '0.00',
    });
    assert.equal(feb.rows[0].cells[2].record?.name, sales.name);
    assert.equal(feb.rows[0].cells[4].value, '2026-01-31');
    assert.equal(feb.rows[0].cells[6].value, '100.00');
    assert.equal(
      (await get('AgedReceivables', '2026-03-31')).reconciliation.ledgerTotal,
      '0.00',
    );
    const ap = await get('AgedPayables', '2026-02-28');
    assert.equal(ap.reconciliation.ledgerTotal, '125.00');
    assert.equal(ap.rows[0].cells[4].value, '2026-01-07');
    assert.equal(ap.rows[0].cells[7].value, '125.00');
    const invoice = (await engine.call(admin, 'document.get', {
      schema: 'SalesInvoice',
      name: sales.name,
    })) as Document;
    await assert.rejects(
      () =>
        engine.call(admin, 'document.cancel', {
          schema: 'SalesInvoice',
          name: sales.name,
          expectedVersion: invoice.version,
          reason: 'Check linked payment guard',
          idempotencyKey: 'pilot-sales-cancel',
        }),
      /resolve posted payment/i,
    );
    const readBack = (await engine.call(admin, 'document.get', {
      schema: 'Payment',
      name: paid.name,
    })) as Document;
    assert.equal(readBack.status, 'Posted');
    await engine.call(admin, 'document.cancel', {
      schema: 'Payment',
      name: paid.name,
      expectedVersion: readBack.version,
      reason: 'Correct a duplicate payment',
      idempotencyKey: 'pilot-payment-cancel',
    });
    assert.equal(
      (await get('AgedReceivables', '2026-03-31')).reconciliation.ledgerTotal,
      '100.00',
    );
    const replacementDraft = await create(
      engine,
      'Payment',
      data,
      'replacement-payment',
    );
    const replacement = await submit(
      engine,
      'Payment',
      replacementDraft,
      'replacement-payment-post',
    );
    const imported = (await engine.call(admin, 'bank.import', {
      bankAccount: 'Test Bank',
      sourceLabel: 'March fixture',
      format: 'csv',
      content: 'date,amount,fitid\n2026-03-05,100.00,paid-invoice-fixture\n',
      idempotencyKey: 'payment-bank-line',
    })) as { result: { lines: Array<{ name: string }> } };
    const name = imported.result.lines[0].name;
    await engine.call(admin, 'bank.match', {
      name,
      schema: 'Payment',
      documentName: replacement.name,
      idempotencyKey: 'payment-bank-match',
    });
    await engine.call(admin, 'bank.reconcile', {
      bankAccount: 'Test Bank',
      statementDate: '2026-03-31',
      endingBalance: '100.00',
      names: [name],
      idempotencyKey: 'payment-bank-cleared',
    });
    await assert.rejects(
      () =>
        engine.call(admin, 'document.cancel', {
          schema: 'Payment',
          name: replacement.name,
          expectedVersion: replacement.version,
          reason: 'Check cleared payment protection',
          idempotencyKey: 'protected-payment-cancel',
        }),
      /dated correction/,
    );
    const linked = (await engine.call(admin, 'document.get', {
      schema: 'SalesInvoice',
      name: sales.name,
    })) as Document;
    await assert.rejects(
      () =>
        engine.call(admin, 'document.cancel', {
          schema: 'SalesInvoice',
          name: linked.name,
          expectedVersion: linked.version,
          reason: 'Check linked cleared payment protection',
          idempotencyKey: 'protected-invoice-cancel',
        }),
      /resolve posted payment/i,
    );
    assert.equal(
      (await get('AgedReceivables', '2026-03-31')).reconciliation.ledgerTotal,
      '0.00',
    );
  }));
