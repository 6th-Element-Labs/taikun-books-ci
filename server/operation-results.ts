import { z } from 'zod';
import { Action, writeActions } from './contracts';

const text = z.string();
const count = z.number().int().nonnegative();
const jsonObject = z.record(z.string(), z.unknown());
const list = (record: z.ZodType) => z.object({
  records: z.array(record), total: count, limit: count, offset: count,
}).loose();
const document = z.object({ schema: text, name: text, version: text, status: text, data: jsonObject }).loose();
const draft = z.object({
  id: text, messageId: text, status: text, documentKind: z.enum(['receipt', 'bill', 'unknown']),
  vendor: text, total: text, currency: text, invoiceNumber: text, dueDate: text,
  updated: text, postedName: text, postedSchema: text,
}).loose();
const job = z.object({
  messageId: text, subject: text.nullable(), state: z.enum(['queued', 'processing', 'retry', 'failed']),
  attempts: count, updated: text, available: text, error: text.nullable(),
  originalAvailable: z.union([z.literal(0), z.literal(1)]),
}).loose();
const bankLine = z.object({ name: text, date: text, amount: text, bankAccount: text, status: text }).loose();
const bankMatch = z.object({ status: text, documentSchema: text, documentName: text }).loose();
const evidence = z.object({ id: text, filename: text, sha256: text, bytes: count }).loose();
const downloaded = z.object({ filename: text, contentBase64: text }).loose();
const queued = z.object({ queued: count });
const billRule = z.object({ supplier: text, category: text, maximum: text, updated: text });
const usageCounts = z.object({
  calls: count,
  tokens: count,
  callsWithTokens: count,
  costUsd: z.number().nonnegative().nullable(),
  pricedCalls: count,
  failedCalls: count,
  averageLatencyMs: count.nullable(),
});
const descriptions = {
  'company.status': z.object({ configured: z.boolean(), capabilities: jsonObject }).loose(),
  'schema.list': z.array(z.object({ name: text, label: text }).loose()),
  'schema.get': z.object({ name: text, fields: z.array(jsonObject), defaults: jsonObject }).loose(),
  'document.list': list(document),
  'document.get': document,
  'document.create': document,
  'document.update': document,
  'document.submit': document,
  'document.cancel': document,
  'report.list': z.array(z.object({ name: text, title: text })),
  'report.run': z.object({ title: text, rows: z.array(z.object({ cells: z.array(jsonObject) }).loose()) }).loose(),
  'report.export': z.object({ filename: text, mimeType: text, content: text }),
  'bank.list': list(bankLine),
  'bank.sync': z.object({ added: count, updated: count, removed: count, held: count }),
  'bank.import': z.object({ inserted: count, replayed: count, lines: z.array(z.object({ name: text, status: text })) }),
  'bank.suggest': z.object({ candidates: z.array(z.object({ schema: text, name: text, date: text, amount: text })) }),
  'bank.match': bankMatch,
  'bank.bill.apply': bankMatch,
  'bank.bill.list': z.object({
    candidates: z.array(z.object({
      name: text, party: text, expectedVersion: text, outstandingAmount: text, supplierInvoiceNumber: text.nullable(),
    }).loose()),
  }),
  'mail.poll': z.object({ disabled: z.boolean(), polled: count, stored: count, skipped: count }).loose(),
  'mail.list': list(z.object({ messageId: text, subject: text.nullable(), received: text }).loose()),
  'mail.intake.list': list(job),
  'mail.intake.metrics': z.object({
    windowDays: count, jobs: z.record(text, count), oldestPending: text.nullable(),
    approved: count, corrected: count, possibleDuplicates: count, averageReviewMinutes: count.nullable(),
  }),
  'model.usage': z.object({
    since: text.nullable(), until: text,
    totals: usageCounts, workflows: z.array(usageCounts.extend({ workflow: text })),
    recent: z.array(z.object({
      id: text, runId: text.nullable(), workflow: text, created: text, model: text.nullable(),
      tokens: count.nullable(), outcome: text.nullable(), latencyMs: count.nullable(),
      costUsd: z.number().nonnegative().nullable(),
    })),
    offset: count, limit: count,
  }),
  'mail.intake.original': downloaded,
  'mail.intake.retry': queued,
  'evidence.list': list(evidence),
  'evidence.get': downloaded,
  'evidence.ingest': evidence,
  'expense.draft.list': list(draft),
  'expense.draft.get': draft.extend({ sourceText: text, attachments: z.array(z.object({ id: text, filename: text })) }),
  'expense.draft.preview': z.object({ expectedUpdated: text }).loose(),
  'expense.draft.update': draft,
  'expense.draft.withdraw': draft,
  'expense.draft.linkBill': draft,
  'expense.draft.reject': draft,
  'expense.draft.accept': draft,
  'expense.draft.extract': queued,
  'expense.draft.sync': queued,
  'expense.bill.rules': z.object({ rules: z.array(billRule), suppliers: z.array(text) }),
  'expense.bill.rule.save': billRule.or(z.object({ supplier: text, disabled: z.literal(true) })),
  'expense.bill.batch.list': z.object({
    records: z.array(z.object({ id: text, expectedUpdated: text, ruleUpdated: text, total: text }).loose()),
  }),
  'expense.bill.batch.approve': z.object({ records: z.array(draft) }),
} satisfies Partial<Record<Action, z.ZodType>>;

export function operationResultSchema(action: Action): z.ZodType {
  const declared: Partial<Record<Action, z.ZodType>> = descriptions;
  const result = declared[action] || z.unknown();
  return writeActions.has(action)
    ? z.object({
        result,
        receipt: z.object({ id: text, actor: text, actorKind: text, action: z.literal(action), created: text }),
      })
    : result;
}
