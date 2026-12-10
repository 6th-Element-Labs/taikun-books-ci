import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { classifyError } from './errors';
import { workbookActions, workbookPayloads } from './workbook-contract';
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Role = 'submitter' | 'reader' | 'bookkeeper' | 'admin';
export const evidenceRelayId = 'agent:shared-inbox';
export const groups = ['admin', 'write', 'read', 'receipts'] as const;
export type Group = (typeof groups)[number];
export const GROUP_ORDER: Group[] = ['admin', 'write', 'read', 'receipts'];
export function groupsFromRole(role: Role): Group[] {
  if (role === 'admin') return ['admin'];
  if (role === 'bookkeeper') return ['write', 'receipts'];
  if (role === 'reader') return ['read'];
  return ['receipts'];
}
export function roleFromGroups(value: readonly Group[]): Role {
  if (value.includes('admin')) return 'admin';
  if (value.includes('write')) return 'bookkeeper';
  if (value.includes('read')) return 'reader';
  return 'submitter';
}
export function parseGroups(value: unknown): Group[] {
  let raw: unknown[] = [];
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      raw = Array.isArray(parsed) ? parsed : [];
    } catch {
      raw = [];
    }
  } else if (Array.isArray(value)) raw = value;
  const found = new Set<Group>();
  for (const item of raw) {
    if (item === 'admin' || item === 'write' || item === 'read' || item === 'receipts')
      found.add(item);
  }
  return GROUP_ORDER.filter((group) => found.has(group));
}
export function normalizeGroups(value: unknown, fallbackRole?: Role): Group[] {
  const parsed = parseGroups(value);
  if (parsed.length) return parsed;
  return fallbackRole ? groupsFromRole(fallbackRole) : ['receipts'];
}
export type TransportKind = 'http' | 'mcp' | 'internal';
export interface Actor {
  id: string;
  role: Role;
  kind: 'human' | 'agent';
  companyId: string;
  groups?: Group[];
  loginEmail?: string;
  emailVerified?: boolean;
  authVersion?: string;
}
export interface ExecutionContext {
  actor: Actor;
  transport: TransportKind;
  requestId: string;
  tokenHash?: string;
}
export function newRequestId() {
  return randomUUID();
}
export function executionContext(
  actor: Actor,
  transport: TransportKind,
  requestId: string = newRequestId(),
  tokenHash?: string,
): ExecutionContext {
  return tokenHash
    ? { actor, transport, requestId, tokenHash }
    : { actor, transport, requestId };
}
export { classifyError };
export const writableSchemas = [
  'Account',
  'Party',
  'Address',
  'Item',
  'Tax',
  'SalesQuote',
  'SalesInvoice',
  'PurchaseInvoice',
  'Payment',
  'JournalEntry',
] as const;
export const readableSchemas = [
  ...writableSchemas,
  'AccountingLedgerEntry',
  'Currency',
  'NumberSeries',
  'UOM',
  'PaymentMethod',
] as const;
export const admittedReports = [
  'GeneralLedger',
  'TrialBalance',
  'ProfitAndLoss',
  'BalanceSheet',
  'AgedReceivables',
  'AgedPayables',
] as const;
export const actions = [
  'company.status',
  'company.configure',
  'schema.list',
  'schema.get',
  'document.list',
  'document.get',
  'document.create',
  'document.update',
  'document.submit',
  'document.cancel',
  'report.list',
  'report.run',
  'report.export',
  'forecast.scenario.list',
  'forecast.scenario.get',
  'forecast.scenario.create',
  'forecast.scenario.copy',
  'forecast.scenario.update',
  'forecast.scenario.freeze',
  'forecast.run',
  'forecast.compare',
  ...workbookActions,
  'migration.opening.preview',
  'migration.opening.post',
  'period.list',
  'period.close',
  'period.year_end',
  'audit.list',
  'connections.status',
  'model.usage',
  'bank.import',
  'bank.sync',
  'bank.list',
  'bank.suggest',
  'bank.match',
  'bank.bill.list',
  'bank.bill.apply',
  'bank.add',
  'bank.exclude',
  'bank.include',
  'bank.reconcile',
  'bank.reconciliations',
  'mail.poll',
  'mail.list',
  'mail.intake.list',
  'mail.intake.metrics',
  'mail.intake.retry',
  'mail.intake.original',
  'evidence.ingest',
  'evidence.list',
  'evidence.get',
  'evidence.attach',
  'evidence.detach',
  'expense.draft.list',
  'expense.draft.get',
  'expense.draft.linkBill',
  'expense.draft.preview',
  'expense.funding.get',
  'expense.funding.configure',
  'expense.draft.sync',
  'expense.draft.update',
  'expense.draft.withdraw',
  'expense.draft.accept',
  'expense.draft.reject',
  'expense.draft.extract',
  'expense.bill.rules',
  'expense.bill.rule.save',
  'expense.bill.batch.list',
  'expense.bill.batch.approve',
  'user.list',
  'user.get',
  'user.create',
  'user.invite',
  'user.update',
  'user.disable',
  'user.resetPassword',
  'user.createToken',
  'me.get',
  'me.changePassword',
  'me.tokens.list',
  'me.tokens.create',
  'me.tokens.revoke',
] as const;
export type Action = (typeof actions)[number];
const key = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/);
const name = z.string().min(1).max(160);
export const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s,
    'Use a valid YYYY-MM-DD date',
  );
const openingInput = {
  date,
  sourceLabel: z.string().trim().min(1).max(160),
  content: z.string().min(1).max(400_000),
};
const forecastMonth = z
  .string()
  .regex(/^20\d\d-(0[1-9]|1[0-2])$/, 'Use YYYY-MM (2000–2099)');
const forecastAmount = z.number().int().max(10_000_000_000);
const forecastMoney = forecastAmount.nonnegative();
const forecastName = z.string().trim().min(1).max(160);
const scenarioId = z.string().uuid();
const scenarioVersion = z.number().int().positive().safe();
const scenarioEdit = {
  id: scenarioId,
  expectedVersion: scenarioVersion,
  idempotencyKey: key,
};
export const forecastDrivers = z
  .object({
    openingCashCents: forecastAmount.min(-10_000_000_000),
    firstMonthRevenueCents: forecastMoney,
    monthlyRevenueGrowthBps: z.number().int().min(-10_000).max(10_000),
    costOfRevenueBps: z.number().int().min(0).max(100_000),
    collectionLagMonths: z.number().int().min(0).max(12),
    monthlyOperatingExpensesCents: forecastMoney,
    personnel: z
      .array(
        z
          .object({
            role: forecastName,
            startMonth: forecastMonth,
            headcount: z.number().int().min(1).max(1000),
            monthlyCostPerPersonCents: forecastMoney,
          })
          .strict(),
      )
      .max(100),
  })
  .strict();
export const payloads = {
  'company.status': z.object({}).strict(),
  'company.configure': z
    .object({
      companyName: name,
      fullname: name,
      email: z.string().email(),
      bankName: name,
      fiscalYearStart: date,
      fiscalYearEnd: date,
      idempotencyKey: key,
    })
    .strict()
    .refine(
      (p) => p.fiscalYearStart <= p.fiscalYearEnd,
      'Fiscal year ends before it starts',
    ),
  'schema.list': z.object({}).strict(),
  'schema.get': z.object({ schema: name }).strict(),
  'document.list': z
    .object({
      schema: name,
      search: z.string().max(160).optional(),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).max(100000).default(0),
    })
    .strict(),
  'document.get': z.object({ schema: name, name }).strict(),
  'document.create': z
    .object({ schema: name, data: z.record(z.string(), z.unknown()), idempotencyKey: key })
    .strict(),
  'document.update': z
    .object({
      schema: name,
      name,
      data: z.record(z.string(), z.unknown()),
      expectedVersion: z.string().length(64),
      idempotencyKey: key,
    })
    .strict(),
  'document.submit': z
    .object({
      schema: name,
      name,
      expectedVersion: z.string().length(64),
      idempotencyKey: key,
    })
    .strict(),
  'document.cancel': z
    .object({
      schema: name,
      name,
      expectedVersion: z.string().length(64),
      reason: z.string().min(3).max(500),
      idempotencyKey: key,
    })
    .strict(),
  'report.list': z.object({}).strict(),
  'report.run': z
    .object({
      report: z.enum(admittedReports),
      filters: z
        .record(z.string(), z.union([z.string().max(160), z.number().finite(), z.boolean()]))
        .default({}),
    })
    .strict(),
  'report.export': z
    .object({
      report: z.enum(admittedReports),
      filters: z
        .record(z.string(), z.union([z.string().max(160), z.number().finite(), z.boolean()]))
        .default({}),
    })
    .strict(),
  'forecast.scenario.list': z
    .object({
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().nonnegative().max(100000).default(0),
    })
    .strict(),
  'forecast.scenario.get': z.object({ id: scenarioId }).strict(),
  'forecast.scenario.create': z
    .object({
      name: forecastName,
      startMonth: forecastMonth,
      months: z.number().int().min(1).max(60),
      drivers: forecastDrivers,
      idempotencyKey: key,
    })
    .strict(),
  'forecast.scenario.copy': z.object({ ...scenarioEdit, name: forecastName }).strict(),
  'forecast.scenario.update': z
    .object({
      ...scenarioEdit,
      name: forecastName,
      drivers: forecastDrivers,
    })
    .strict(),
  'forecast.scenario.freeze': z.object(scenarioEdit).strict(),
  'forecast.run': z.object({ id: scenarioId }).strict(),
  'forecast.compare': z.object({ baseId: scenarioId, scenarioId }).strict(),
  ...workbookPayloads,
  'migration.opening.preview': z.object(openingInput).strict(),
  'migration.opening.post': z.object({
    ...openingInput,
    previewDigest: z.string().regex(/^[a-f0-9]{64}$/),
    idempotencyKey: key,
  }).strict(),
  'period.list': z.object({}).strict(),
  'period.close': z
    .object({
      through: date,
      reason: z.string().min(3).max(500),
      bankException: z.string().trim().min(12).max(500).optional(),
      idempotencyKey: key,
    })
    .strict(),
  'period.year_end': z
    .object({
      yearEnd: date,
      reason: z.string().min(3).max(500),
      idempotencyKey: key,
    })
    .strict(),
  'audit.list': z
    .object({
      limit: z.number().int().min(1).max(200).default(50),
      actor: z.string().min(1).max(160).optional(),
      action: z.string().min(1).max(80).optional(),
      record: z.string().min(1).max(160).optional(),
      from: date.optional(),
      to: date.optional(),
      outcome: z.enum(['committed', 'failed', 'replayed']).default('committed'),
    })
    .strict()
    .refine((p) => !p.from || !p.to || p.from <= p.to, 'Date interval is invalid'),
  'connections.status': z.object({}).strict(),
  'model.usage': z.object({
    days: z.enum(['7', '30', '90', 'all']).default('30'),
    offset: z.number().int().nonnegative().default(0),
  }).strict(),
  'bank.sync': z.object({ idempotencyKey: key }).strict(),
  'bank.import': z
    .object({
      bankAccount: name,
      format: z.enum(['csv', 'ofx']),
      content: z.string().min(1).max(1_000_000),
      sourceLabel: name,
      idempotencyKey: key,
    })
    .strict(),
  'bank.list': z
    .object({
      status: z.enum(['review', 'matched', 'added', 'excluded', 'cleared']).optional(),
      bankAccount: name.optional(),
      feedIssues: z.boolean().optional(),
      from: date.optional(),
      to: date.optional(),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).max(100000).default(0),
    })
    .strict()
    .refine((p) => !p.from || !p.to || p.from <= p.to, 'Date interval is invalid'),
  'bank.suggest': z.object({ name }).strict(),
  'bank.match': z
    .object({
      name,
      schema: z.enum(['Payment', 'JournalEntry']),
      documentName: name,
      reason: z.string().min(3).max(500).optional(),
      idempotencyKey: key,
    })
    .strict(),
  'bank.bill.list': z.object({ name, search: z.string().trim().max(160).optional() }).strict(),
  'bank.bill.apply': z.object({
    name, billName: name, expectedVersion: z.string().length(64), idempotencyKey: key,
  }).strict(),
  'bank.add': z
    .object({
      name: name.optional(),
      kind: z.enum(['journal', 'payment']),
      funding: z.enum(['owner']).optional(),
      categoryAccount: name.optional(),
      otherBankAccount: name.optional(),
      party: name.optional(),
      paymentType: z.enum(['Pay', 'Receive']).optional(),
      amount: z
        .string()
        .regex(/^-?\d+\.\d{2}$/)
        .optional(),
      date: date.optional(),
      payee: z.string().max(160).optional(),
      idempotencyKey: key,
    })
    .strict(),
  'bank.exclude': z
    .object({ name, reason: z.string().min(3).max(500), idempotencyKey: key })
    .strict(),
  'bank.include': z
    .object({ name, reason: z.string().min(3).max(500), idempotencyKey: key })
    .strict(),
  'bank.reconciliations': z.object({
    bankAccount: name.optional(),
    limit: z.number().int().min(1).max(200).default(50),
  }).strict(),
  'bank.reconcile': z
    .object({
      bankAccount: name,
      statementDate: date,
      statementReference: z.string().trim().min(3).max(500).optional(),
      openingDate: date.optional(),
      openingBalance: z.string().regex(/^-?\d+\.\d{2}$/).optional(),
      currency: z.literal('USD').optional(),
      endingBalance: z.string().regex(/^-?\d+\.\d{2}$/),
      names: z.array(name).max(200),
      allMatched: z.boolean().optional(),
      idempotencyKey: key,
    })
    .strict()
    .refine((payload) => !payload.allMatched || payload.names.length === 0, 'Select specific lines or all matched lines'),
  'mail.poll': z.object({ idempotencyKey: key }).strict(),
  'mail.list': z
    .object({
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).max(100000).default(0),
    })
    .strict(),
  'mail.intake.metrics': z.object({}).strict(),
  'mail.intake.list': z.object({
    limit: z.number().int().min(1).max(100).default(25),
    offset: z.number().int().min(0).max(100000).default(0),
  }).strict(),
  'mail.intake.retry': z.object({ messageId: z.string().min(1).max(500), idempotencyKey: key }).strict(),
  'mail.intake.original': z.object({ messageId: z.string().min(1).max(500) }).strict(),
  'evidence.ingest': z
    .object({
      filename: name,
      mimeType: z.string().min(1).max(160),
      contentBase64: z.string().min(1).max(6_000_000),
      messageId: z.string().min(1).max(300).optional(),
      subject: z.string().max(300).optional(),
      fromAddr: z.string().max(300).optional(),
      toAddr: z.string().max(300).optional(),
      idempotencyKey: key,
    })
    .strict(),
  'evidence.list': z
    .object({
      messageId: z.string().min(1).max(300).optional(),
      schema: name.optional(),
      recordName: name.optional(),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).max(100000).default(0),
    })
    .strict(),
  'evidence.get': z.object({ id: z.string().uuid() }).strict(),
  'evidence.attach': z
    .object({
      evidenceId: z.string().uuid(),
      schema: z.enum([
        'SalesInvoice',
        'PurchaseInvoice',
        'Payment',
        'JournalEntry',
        'BankLine',
      ]),
      recordName: name,
      idempotencyKey: key,
    })
    .strict(),
  'evidence.detach': z
    .object({
      evidenceId: z.string().uuid(),
      schema: z.enum([
        'SalesInvoice',
        'PurchaseInvoice',
        'Payment',
        'JournalEntry',
        'BankLine',
      ]),
      recordName: name,
      idempotencyKey: key,
    })
    .strict(),
  'expense.draft.list': z
    .object({
      status: z.string().max(40).optional(),
      openOnly: z.boolean().optional(),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).max(100000).default(0),
    })
    .strict(),
  'expense.draft.linkBill': z.object({
    id: z.string().uuid(), expectedUpdated: z.string().datetime(), billName: name, idempotencyKey: key,
  }).strict(),
  'expense.draft.get': z.object({ id: z.string().uuid() }).strict(),
  'expense.draft.preview': z.object({ id: z.string().uuid() }).strict(),
  'expense.funding.get': z.object({}).strict(),
  'expense.funding.configure': z.object({
    cash: name.nullable().optional(),
    card: name.nullable().optional(),
    ownerAdvance: name.nullable().optional(),
    employeePayable: name.nullable().optional(),
    idempotencyKey: key,
  }).strict(),
  'expense.draft.sync': z.object({ idempotencyKey: key }).strict(),
  'expense.draft.update': z
    .object({
      id: z.string().uuid(),
      vendor: z.string().max(160).optional(),
      documentKind: z.enum(['receipt', 'bill', 'unknown']).optional(),
      invoiceNumber: z.string().trim().max(120).optional(),
      dueDate: z.union([date, z.literal('')]).optional(),
      date: date.optional(),
      total: z.string().regex(/^\d+\.\d{2}$/).optional(),
      summary: z.string().max(500).optional(),
      suggestedAccount: name.optional(),
      howPaid: z.enum(['personal', 'company', 'unknown']).optional(),
      funding: z.enum(['cash', 'card', 'ownerAdvance', 'employeePayable']).nullable().optional(),
      currency: z.literal('USD').optional(),
      tax: z.string().regex(/^\d+\.\d{2}$/).optional(),
      expectedUpdated: z.string().datetime().optional(),
      idempotencyKey: key,
    })
    .strict(),
  'expense.draft.withdraw': z.object({ id: z.string().uuid(), idempotencyKey: key }).strict(),
  'expense.draft.accept': z.object({
    id: z.string().uuid(),
    expectedUpdated: z.string().datetime().optional(),
    duplicateReason: z.string().trim().min(12).max(500).optional(),
    idempotencyKey: key,
  }).strict(),
  'expense.draft.reject': z
    .object({
      id: z.string().uuid(),
      reason: z.string().min(3).max(500),
      idempotencyKey: key,
    })
    .strict(),
  'expense.draft.extract': z
    .object({
      id: z.string().uuid().optional(),
      idempotencyKey: key,
    })
    .strict(),
  'expense.bill.rules': z.object({}).strict(),
  'expense.bill.rule.save': z.object({
    supplier: name, category: name, maximum: z.string().regex(/^\d{1,10}\.\d{2}$/),
    expectedUpdated: z.string().datetime().nullable(), idempotencyKey: key,
  }).strict(),
  'expense.bill.batch.list': z.object({}).strict(),
  'expense.bill.batch.approve': z.object({
    selected: z.array(z.object({
      id: z.string().uuid(), expectedUpdated: z.string().datetime(), ruleUpdated: z.string().datetime(),
    }).strict()).min(1).max(20),
    idempotencyKey: key,
  }).strict(),
  'user.list': z.object({}).strict(),
  'user.get': z.object({ id: name }).strict(),
  'user.create': z
    .object({
      email: z.string().email(),
      username: z
        .string()
        .min(1)
        .max(80)
        .regex(/^[A-Za-z0-9._-]+$/),
      displayName: z.string().min(1).max(160).optional(),
      password: z.string().min(10).max(128),
      groups: z.array(z.enum(groups)).min(1).max(4).optional(),
      idempotencyKey: key,
    })
    .strict(),
  'user.invite': z
    .object({
      email: z.string().email(),
      username: z
        .string()
        .min(1)
        .max(80)
        .regex(/^[A-Za-z0-9._-]+$/),
      role: z.enum(['submitter', 'reader', 'bookkeeper', 'admin']),
      expiresAt: z.string().datetime().optional(),
      idempotencyKey: key,
    })
    .strict(),
  'user.update': z
    .object({
      id: name,
      email: z.union([z.string().email(), z.literal('')]).optional(),
      displayName: z.string().min(1).max(160).optional(),
      role: z.enum(['submitter', 'reader', 'bookkeeper', 'admin']).optional(),
      groups: z.array(z.enum(groups)).min(1).max(4).optional(),
      disabled: z.boolean().optional(),
      idempotencyKey: key,
    })
    .strict(),
  'user.disable': z.object({ id: name, idempotencyKey: key }).strict(),
  'user.resetPassword': z
    .object({
      id: name,
      password: z.string().min(10).max(128),
      idempotencyKey: key,
    })
    .strict(),
  'user.createToken': z
    .object({
      id: name,
      label: name.optional(),
      idempotencyKey: key,
    })
    .strict(),
  'me.get': z.object({}).strict(),
  'me.changePassword': z
    .object({
      currentPassword: z.string().min(1).max(128),
      newPassword: z.string().min(10).max(128),
      idempotencyKey: key,
    })
    .strict(),
  'me.tokens.list': z.object({}).strict(),
  'me.tokens.create': z
    .object({
      label: name,
      role: z.enum(['submitter', 'reader', 'bookkeeper', 'admin']).optional(),
      idempotencyKey: key,
    })
    .strict(),
  'me.tokens.revoke': z.object({ id: z.string().uuid(), idempotencyKey: key }).strict(),
} satisfies Record<Action, z.ZodTypeAny>;
export const writeActions = new Set<Action>([
  'company.configure',
  'document.create',
  'document.update',
  'document.submit',
  'document.cancel',
  'forecast.scenario.create',
  'forecast.scenario.copy',
  'forecast.scenario.update',
  'forecast.scenario.freeze',
  'forecast.workbook.create',
  'forecast.workbook.import',
  'forecast.workbook.save',
  'forecast.workbook.editCells',
  'forecast.workbook.mapActuals',
  'forecast.workbook.explain',
  'forecast.workbook.rollForward',
  'forecast.workbook.restore',
  'forecast.workbook.approve',
  'forecast.workbook.addDrivers',
  'forecast.workbook.copy',
  'migration.opening.post',
  'period.close',
  'period.year_end',
  'bank.import',
  'bank.sync',
  'bank.match',
  'bank.bill.apply',
  'bank.add',
  'bank.exclude',
  'bank.include',
  'bank.reconcile',
  'mail.poll',
  'mail.intake.retry',
  'evidence.ingest',
  'evidence.attach',
  'evidence.detach',
  'expense.draft.sync',
  'expense.draft.update',
  'expense.draft.linkBill',
  'expense.draft.withdraw',
  'expense.draft.accept',
  'expense.funding.configure',
  'expense.draft.reject',
  'expense.draft.extract',
  'expense.bill.rule.save',
  'expense.bill.batch.approve',
  'user.create',
  'user.invite',
  'user.update',
  'user.disable',
  'user.resetPassword',
  'user.createToken',
  'me.changePassword',
  'me.tokens.create',
  'me.tokens.revoke',
]);
export const adminActions = new Set<Action>([
  'model.usage',
  'company.configure',
  'document.cancel',
  'forecast.workbook.approve',
  'forecast.scenario.freeze',
  'migration.opening.preview',
  'migration.opening.post',
  'period.close',
  'period.year_end',
  'bank.include',
  'mail.poll',
  'expense.funding.configure',
  'expense.bill.rule.save',
  'user.list',
  'user.get',
  'user.create',
  'user.invite',
  'user.update',
  'user.disable',
  'user.resetPassword',
  'user.createToken',
]);
export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export function actorFrom(context: Actor | ExecutionContext): Actor {
  return 'transport' in context ? context.actor : context;
}
export interface AccountingEngine {
  call(
    context: Actor | ExecutionContext,
    action: Action,
    payload: Record<string, unknown>,
  ): Promise<Json>;
  close(): Promise<void>;
  health(): { ready: boolean; stopping: boolean };
  probeReadiness?(): Promise<boolean>;
  setAuthorize?(authorize: (context: ExecutionContext) => Promise<Actor>): void;
  verifyPassword(username: string, password: string): Promise<Actor>;
  registerUser(input: {
    email: string;
    displayName: string;
    password: string;
  }): Promise<Actor>;
  acceptInvitation(
    token: string,
    password: string,
    displayName?: string,
  ): Promise<Actor>;
  requestPasswordReset(
    email: string,
    deliver: boolean,
  ): Promise<{ to: string; token: string; expires: string } | null>;
  resetPasswordWithToken(token: string, password: string): Promise<{ id: string }>;
  lookupToken(tokenHash: string): Promise<Actor | 'disabled' | 'revoked' | null>;
}
