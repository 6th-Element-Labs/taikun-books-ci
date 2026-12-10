import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { ensureInstance } from '../../scripts/taikun/instance.mjs';
import lockfile from 'proper-lockfile';
import { DateTime } from 'luxon';
import { Fyo } from 'fyo';
import { DatabaseManager } from 'backend/database/manager';
import { models } from 'models/index';
import { openEngine, reportModels } from './bridge';
import { applyServiceMigrations } from './migrations';
import setupCompany from './setup';
import {
  Actor,
  Action,
  AppError,
  ExecutionContext,
  Json,
  payloads,
  writeActions,
  AccountingEngine,
  admittedReports,
  actorFrom,
  evidenceRelayId,
  executionContext,
  readableSchemas,
  writableSchemas,
} from '../contracts';
import { isReadableSchema, isWritableSchema, visibleActions } from '../capabilities';
import { Doc } from 'fyo/model/doc';
import { Schema } from 'schemas/types';
import {
  addBankLine,
  applyBankFeed,
  applyBankBill,
  bankBillCandidates,
  bankImportStatus,
  checkBankCancellation,
  checkBankClose,
  excludeBankLine,
  importBankLines,
  includeBankLine,
  listBankLines,
  listReconciliations,
  matchBankLine,
  reconcileBank,
  resetBankLineAfterCancel,
  suggestBankLine,
} from './bank';
import { openingPreview } from './opening-balances';
import { agingTitles, isAgingReport, runAgingReport } from './aging';
import { auditRequest, storedResult } from './credential-audit';
import { closeYear, resetYearEndAfterCancel, yearEndJournalNames } from './year-end';
import type { BankFeed, BankFeedBatch } from './plaid';
import { disabledMailbox, type MailboxPort } from './mailbox';
import { dispatchForecast } from './forecast';
import { dispatchWorkbook } from './planning-workbooks';
import { isWorkbookAction } from '../workbook-contract';
import {
  attachEvidence,
  detachEvidence,
  getEvidence,
  ingestEvidence,
  listEvidence,
  listMail,
  fetchMail,
  saveMail,
} from './evidence';
import { createIntakeWorker, enqueueUnprocessed, intakeMetrics, intakeStatus, originalMail, requeueIntake } from './intake';
import { extractReceipt } from './extract-receipt';
import { modelUsage } from './model-usage';
import {
  acceptExpenseDraft,
  approveRoutineBills,
  billRules,
  routineBillList,
  saveBillRule,
  configureExpenseFunding,
  expenseFunding,
  previewExpenseDraft,
  getExpenseDraft,
  listExpenseDrafts,
  linkExpenseToBill,
  rejectExpenseDraft,
  updateExpenseDraft,
  withdrawExpenseDraft,
} from './expenses';
import {
  acceptInvitation as acceptUserInvitation,
  dispatchIdentity,
  importAuthRegistry,
  lookupToken as lookupStoredToken,
  registerPublicUser,
  requestPasswordReset,
  resetPasswordWithToken,
  verifyUserPassword,
} from './identity';

const labels: Record<string, string> = {
  Party: 'Contacts',
  PurchaseInvoice: 'Bills',
  SalesInvoice: 'Invoices',
  SalesQuote: 'Quotes',
  Account: 'Chart of accounts',
  AccountingLedgerEntry: 'Ledger entries',
  Item: 'Items',
  JournalEntry: 'Journals',
  Payment: 'Payments',
  Tax: 'Taxes',
  Address: 'Addresses',
  Currency: 'Currencies',
  NumberSeries: 'Number series',
  UOM: 'Units',
  PaymentMethod: 'Payment methods',
};
const systemFields = new Set([
  'created',
  'modified',
  'createdBy',
  'modifiedBy',
  'submitted',
  'cancelled',
  'parent',
  'parentfield',
  'parenttype',
  'idx',
  'reverted',
  'reverts',
]);
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return (
    '{' +
    Object.keys(value)
      .sort()
      .map(
        (k) =>
          JSON.stringify(k) + ':' + canonical((value as Record<string, unknown>)[k]),
      )
      .join(',') +
    '}'
  );
}
const hash = (value: unknown) =>
  createHash('sha256').update(canonical(value)).digest('hex');
const plain = (value: unknown): Json => JSON.parse(JSON.stringify(value));
type ReportFilterField = {
  fieldname: string;
  fieldtype: string;
  options?: Array<string | { value: string }>;
};
type ReportFilterHost = {
  filters: ReportFilterField[];
  filterMap: Record<string, unknown>;
  metaFilters?: string[];
  title: string;
  columns: unknown;
  reportData: unknown;
  getFilters: () => ReportFilterField[] | Promise<ReportFilterField[]>;
  set: (key: string, value: never, callPostSet?: boolean) => Promise<void>;
  setDefaultFilters: () => void | Promise<void>;
  updateData: (key?: string, force?: boolean) => Promise<void>;
};
async function applyReportFilter(
  report: ReportFilterHost,
  key: string,
  value: unknown,
) {
  const field = report.filters.find((item) => item.fieldname === key);
  if (!field)
    throw new AppError(400, 'invalid_filter', `Unknown report filter ${key}`);
  if (field.fieldtype === 'Date') {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
      throw new AppError(400, 'invalid_date', 'Invalid report date');
    const date = DateTime.fromISO(value, { zone: 'utc' });
    if (!date.isValid || date.toISODate() !== value)
      throw new AppError(400, 'invalid_date', 'Invalid report date');
  } else if (
    field.fieldtype === 'Select' &&
    field.options &&
    !field.options.some((option) =>
      typeof option === 'string' ? option === value : option.value === value,
    )
  )
    throw new AppError(400, 'invalid_filter', `Invalid option for ${key}`);
  else if (field.fieldtype === 'Check' && typeof value !== 'boolean')
    throw new AppError(400, 'invalid_filter', `${key} must be a boolean`);
  else if (
    field.fieldtype === 'Int' &&
    (typeof value !== 'number' || !Number.isInteger(value))
  )
    throw new AppError(400, 'invalid_filter', `${key} must be an integer`);
  else if (
    ['Link', 'DynamicLink', 'Data', 'AutoComplete'].includes(field.fieldtype) &&
    typeof value !== 'string'
  )
    throw new AppError(400, 'invalid_filter', `${key} must be a string`);
  await report.set(key, value as never, false);
}
function assertReportWindow(report: ReportFilterHost) {
  const from = report.filterMap.fromDate;
  const to = report.filterMap.toDate;
  if (typeof from === 'string' && typeof to === 'string' && from > to)
    throw new AppError(400, 'invalid_date', 'Report date range is invalid');
  const fromYear = report.filterMap.fromYear;
  const toYear = report.filterMap.toYear;
  if (
    typeof fromYear === 'number' &&
    typeof toYear === 'number' &&
    fromYear > toYear
  )
    throw new AppError(400, 'invalid_date', 'Report date range is invalid');
}

export type EngineOptions = {
  companyId?: string;
  lockStaleMs?: number;
  afterOpen?: () => Promise<void> | void;
  beforeWork?: () => Promise<void> | void;
  beforeCommit?: () => Promise<void> | void;
  afterCommit?: () => Promise<void> | void;
  authorize?: (context: ExecutionContext) => Promise<Actor>;
  mailbox?: MailboxPort;
  evidenceDir?: string;
  extractDocument?: typeof extractReceipt;
  aiConfigured?: () => boolean;
  pollIntervalMs?: number;
  bankFeed?: BankFeed;
  bankSyncIntervalMs?: number;
};
const QUEUE_WAIT_LIMIT = 32;

export async function createEngine(
  dbPath: string,
  options: EngineOptions = {},
): Promise<AccountingEngine> {
  const companyId = options.companyId || 'taikun';
  if (options.companyId && dbPath !== ':memory:') await ensureInstance(path.dirname(dbPath), companyId);
  let release: undefined | (() => Promise<void>);
  let fyo: Fyo | undefined;
  let dm: DatabaseManager | undefined;
  try {
    if (dbPath !== ':memory:') {
      await mkdir(path.dirname(path.resolve(dbPath)), { recursive: true, mode: 0o700 });
      const file = await open(dbPath, 'a', 0o600);
      await file.close();
      dbPath = await realpath(dbPath);
      release = await lockfile.lock(dbPath, {
        realpath: true,
        retries: 0,
        stale: options.lockStaleMs ?? 30000,
      });
    }
    ({ fyo, dm } = await openEngine(dbPath));
    await options.afterOpen?.();
    const core = dm.db!;
    const db = core.knex!;
    await db.raw('PRAGMA journal_mode=WAL');
    await db.raw('PRAGMA busy_timeout=5000');
    await db.raw('PRAGMA synchronous=FULL');
    for (const [name, create] of Object.entries({
      TBReceipt: (t) => {
        t.string('key').primary();
        t.string('requestHash').notNullable();
        t.text('response').notNullable();
        t.string('created').notNullable();
      },
      TBAudit: (t) => {
        t.increments('sequence');
        t.string('id').unique();
        t.string('actor');
        t.string('actorKind');
        t.string('action');
        t.text('request');
        t.text('result');
        t.string('created');
      },
      TBPeriodLock: (t) => {
        t.string('through').primary();
        t.string('reason');
        t.string('actor');
        t.string('created');
      },
    })) {
      if (!(await db.schema.hasTable(name))) await db.schema.createTable(name, create);
    }
    await applyServiceMigrations(db, dbPath);
    const identity = await db('TBBookIdentity').where({ name: 'company' }).first();
    if (identity && identity.companyId !== companyId)
      throw new AppError(503, 'recovery_required', 'The ledger belongs to another Books company');
    if (!identity) {
      if (companyId !== 'taikun') {
        const existing = await db('TBReceipt').first('key');
        if (existing)
          throw new AppError(503, 'recovery_required', 'An existing legacy ledger cannot be assigned to another company');
      }
      await db('TBBookIdentity').insert({ name: 'company', companyId });
    }
    await db('TBMailIntake').where({ state: 'processing' })
      .update({ state: 'retry', attempts: db.raw('max(attempts - 1, 0)'), available: new Date().toISOString() });
    if (dbPath !== ':memory:')
      await importAuthRegistry(db, path.join(path.dirname(dbPath), 'auth.json'), companyId);
  } catch (error) {
    await fyo?.close().catch(() => {});
    await release?.().catch(() => {});
    throw error;
  }
  const core = dm.db!;
  const db = core.knex!;
  const mailbox = options.mailbox ?? disabledMailbox;
  const bankFeed = options.bankFeed;
  const bankSyncIntervalMs = options.bankSyncIntervalMs ?? 0;
  const bankActor: Actor = { id: 'system:bank-feed', role: 'bookkeeper', kind: 'agent', companyId };
  let bankSyncError: 'reconnect_required' | 'sync_failed' | null = null;
  let activeBankSync: Promise<Json> | undefined;
  const evidenceDir =
    options.evidenceDir ||
    path.join(dbPath === ':memory:' ? process.cwd() : path.dirname(dbPath), 'evidence');
  const emailIntake = mailbox.configured || mailbox.mailAddress ? 'admitted' : 'not_connected';
  let tail: Promise<unknown> = Promise.resolve();
  let stopping = false;
  let ready = true;
  let waiting = 0;
  const queued = <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.catch(() => {});
    return next;
  };
  const admit = () => {
    if (!ready)
      throw new AppError(
        503,
        'recovery_required',
        'The accounting service must be restarted before it can accept work',
      );
    if (stopping)
      throw new AppError(503, 'closed', 'The accounting service is stopping');
    if (waiting >= QUEUE_WAIT_LIMIT)
      throw new AppError(
        503,
        'queue_full',
        'The service is busy. Retry this request shortly.',
      );
    waiting += 1;
  };
  async function resetCache() {
    await fyo.db.init();
    await fyo.initializeAndRegister(models, {}, true);
    for (const schema of Object.values(fyo.schemaMap))
      if (schema?.isSingle && schema.name !== 'SetupWizard')
        await fyo.doc.getDoc(schema.name);
    const currencies = await fyo.db.getAll('Currency', { fields: ['name', 'symbol'] });
    fyo.currencySymbols = Object.fromEntries(currencies.map((c) => [c.name, c.symbol]));
    fyo.store.skipTelemetryLogging = true;
  }
  const configured = () => Boolean(fyo.singles.AccountingSettings?.setupComplete);
  function schemaFor(name: unknown, write = false): Schema {
    if (
      typeof name !== 'string' ||
      !(write ? isWritableSchema(name) : isReadableSchema(name))
    )
      throw new AppError(
        404,
        'schema_unavailable',
        'This record type is not exposed by the accounting service',
      );
    return fyo.schemaMap[name]!;
  }
  const postingDateField: Record<string, string> = {
    JournalEntry: 'date',
    SalesInvoice: 'date',
    PurchaseInvoice: 'date',
    Payment: 'date',
    SalesQuote: 'date',
  };
  function accountingDate(
    schema: Schema,
    source: { [key: string]: unknown } | undefined,
  ) {
    if (!schema.isSubmittable) return;
    const field = postingDateField[schema.name];
    if (!field)
      throw new AppError(
        409,
        'invalid_state',
        `No accounting-date mapping for ${schema.name}`,
      );
    const value = source?.[field];
    if (!value)
      throw new AppError(
        400,
        'invalid_date',
        `A valid accounting date is required for ${schema.name}`,
      );
    return value;
  }
  async function locked(dateValue: unknown) {
    if (!dateValue) return;
    const dateText =
      dateValue instanceof Date
        ? DateTime.fromJSDate(dateValue).toISODate()
        : String(dateValue).slice(0, 10);
    const lock = await core.knex!('TBPeriodLock').orderBy('through', 'desc').first();
    if (lock && dateText! <= lock.through)
      throw new AppError(
        409,
        'period_locked',
        `The books are closed through ${lock.through}`,
      );
  }
  function fieldsFor(schema: Schema, doc?: Doc): Json[] {
    return schema.fields
      .filter(
        (f) =>
          !systemFields.has(f.fieldname) &&
          !['Secret', 'Password'].includes(f.fieldtype),
      )
      .map((field) => {
        const dynamic = doc?.readOnly?.[field.fieldname];
        const readOnly = Boolean(
          field.readOnly ||
          field.computed ||
          (typeof dynamic === 'function' && dynamic()) ||
          (field.fieldname === 'name' && (schema.naming !== 'manual' || doc?.inserted)),
        );
        const result: Record<string, unknown> = {
          name: field.fieldname,
          label: field.label || field.fieldname,
          type: field.fieldtype,
          required: Boolean(field.required),
          readOnly,
          hidden: Boolean(
            field.hidden ||
            (typeof doc?.hidden?.[field.fieldname] === 'function' &&
              doc.hidden[field.fieldname]()),
          ),
          options: 'options' in field ? field.options : undefined,
          target: 'target' in field ? field.target : undefined,
        };
        if (field.fieldtype === 'Table')
          result.fields = fieldsFor(fyo.schemaMap[field.target!]!);
        return plain(result);
      });
  }
  function validateData(
    schema: Schema,
    data: Record<string, unknown>,
    updating = false,
    doc?: Doc,
  ): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(data)) {
      const field = schema.fields.find((f) => f.fieldname === name);
      const dynamic = doc?.readOnly?.[name];
      if (
        !field ||
        systemFields.has(name) ||
        (field.readOnly &&
          !(name === 'name' && schema.naming === 'manual' && !updating)) ||
        field.computed ||
        (name === 'name' && (updating || schema.naming !== 'manual')) ||
        (typeof dynamic === 'function' && dynamic())
      )
        throw new AppError(400, 'field_read_only', `Field ${name} cannot be supplied`);
      if (['Secret', 'Password', 'Attachment', 'AttachImage'].includes(field.fieldtype))
        throw new AppError(
          400,
          'field_unavailable',
          `Field ${name} requires the document storage service`,
        );
      if (field.fieldtype === 'Table') {
        if (!Array.isArray(value) || value.length > 200)
          throw new AppError(
            400,
            'invalid_table',
            `Field ${name} must contain at most 200 rows`,
          );
        result[name] = value.map((row) => {
          if (!row || Array.isArray(row) || typeof row !== 'object')
            throw new AppError(400, 'invalid_row', 'Invalid child row');
          return validateData(fyo.schemaMap[field.target!]!, row);
        });
        continue;
      }
      if (value !== null && typeof value === 'object')
        throw new AppError(400, 'invalid_value', `Invalid value for ${name}`);
      if (typeof value === 'string' && value.length > 10000)
        throw new AppError(400, 'invalid_value', `Field ${name} is too long`);
      if (
        value !== null &&
        value !== '' &&
        ['Date', 'Datetime'].includes(field.fieldtype) &&
        !DateTime.fromISO(String(value)).isValid
      )
        throw new AppError(400, 'invalid_date', `Invalid date for ${name}`);
      if (
        value !== null &&
        value !== '' &&
        field.fieldtype === 'Currency' &&
        !/^-?\d+(\.\d{1,18})?$/.test(String(value))
      )
        throw new AppError(400, 'invalid_amount', `Use a decimal amount for ${name}`);
      result[name] = value === '' ? null : value;
    }
    return result;
  }
  function serialize(doc: Doc) {
    const data = fyo.db.converter.toRawValueMap(
      doc.schemaName,
      doc.getValidDict(false, false),
    );
    const stored = fyo.db.converter.toRawValueMap(
      doc.schemaName,
      doc.getValidDict(false, true),
    );
    const active = isWritableSchema(doc.schemaName);
    return plain({
      schema: doc.schemaName,
      name: doc.name,
      data,
      version: hash(stored),
      status: doc.schema.isSubmittable
        ? doc.cancelled
          ? 'Cancelled'
          : doc.submitted
            ? 'Posted'
            : 'Draft'
        : 'Active',
      fields: fieldsFor(doc.schema, doc),
      actions: {
        update: active && !doc.submitted && !doc.cancelled,
        submit:
          active && !!doc.schema.isSubmittable && !doc.submitted && !doc.cancelled,
        cancel:
          active && !!doc.schema.isSubmittable && !!doc.submitted && !doc.cancelled,
      },
    });
  }
  async function load(schema: string, name: string) {
    return await fyo.doc.getDoc(schema, name, { skipDocumentCache: true });
  }
  function checkVersion(doc: Doc, expected: unknown) {
    const current = serialize(doc) as Record<string, Json>;
    if (current.version !== expected)
      throw new AppError(
        409,
        'version_conflict',
        'This record changed. Reload it before applying your change.',
      );
  }
  async function dispatch(
    actor: Actor,
    action: Action,
    p: Record<string, unknown>,
    mailBatch?: Awaited<ReturnType<typeof fetchMail>>,
    bankBatch?: BankFeedBatch,
  ): Promise<Json> {
    const now = new Date().toISOString();
    if (action === 'company.status')
      return plain({
        metrics: configured()
          ? await Promise.all(
              ['SalesInvoice', 'PurchaseInvoice', 'Payment', 'JournalEntry'].map(
                async (schema) => ({
                  schema,
                  label: labels[schema],
                  count: Number(
                    (await core.knex!(schema).count({ count: '*' }).first())?.count ||
                      0,
                  ),
                }),
              ),
            )
          : [],
        id: companyId,
        name: configured()
          ? fyo.singles.AccountingSettings?.companyName
          : 'Taikun Books',
        country: 'United States',
        currency: 'USD',
        configured: configured(),
        engine: 'Frappe Books',
        engineVersion: '0.37.0',
        release: '0.1.0',
        actor,
        forwardingAddress: mailbox.mailAddress || null,
        capabilities: {
          accounting: 'available',
          reports: 'available',
          mcp: 'available',
          connectors: 'not_connected',
          emailIntake,
          automation: 'not_configured',
          paymentExecution: 'unavailable',
        },
      });
    if (action === 'company.configure') {
      if (configured())
        throw new AppError(
          409,
          'already_configured',
          'The company is already configured',
        );
      const { idempotencyKey, ...settings } = p;
      await setupCompany(
        dbPath,
        {
          ...settings,
          country: 'United States',
          currency: 'USD',
          logo: null,
          chartOfAccounts: 'United States - Chart of Accounts',
        } as never,
        fyo,
      );
      await resetCache();
      return dispatch(actor, 'company.status', {});
    }
    if (action === 'schema.list')
      return readableSchemas.map((name) =>
        plain({
          name,
          label: labels[name],
          writable: isWritableSchema(name),
          submittable: Boolean(fyo.schemaMap[name]?.isSubmittable),
        }),
      );
    if (action === 'schema.get') {
      const schema = schemaFor(p.schema);
      const draft = configured()
        ? fyo.doc.getNewDoc(schema.name, {}, false)
        : undefined;
      return plain({
        name: schema.name,
        label: labels[schema.name],
        fields: fieldsFor(schema, draft),
        defaults: configured()
          ? fyo.db.converter.toRawValueMap(
              schema.name,
              draft!.getValidDict(true, false),
            )
          : {},
        writable: isWritableSchema(schema.name),
        submittable: Boolean(schema.isSubmittable),
      });
    }
    if (action === 'report.list')
      return admittedReports.map((name) =>
        plain({ name, title: isAgingReport(name) ? agingTitles[name] : reportModels[name].title }),
      );
    if (action === 'model.usage') {
      return plain(await modelUsage(core.knex!, p.days as string, p.offset as number));
    }
    if (action === 'connections.status') {
      const importStatus = await bankImportStatus(core.knex!);
      const checkpoint = bankFeed
        ? await core.knex!('TBBankFeedSync').where({ source: bankFeed.key }).first()
        : undefined;
      const provider = bankFeed ? {
        id: 'plaid',
        label: bankFeed.label,
        bankAccount: bankFeed.bankAccount,
        lastSyncAt: checkpoint?.syncedAt || null,
        lastTrigger: checkpoint?.trigger || null,
        automatic: bankSyncIntervalMs > 0,
        status: bankSyncError || (activeBankSync ? 'syncing' : (checkpoint ? 'connected' : 'ready_to_sync')),
      } : null;
      return plain({
        status: provider?.status || 'not_connected',
        message: provider ? 'Bank transactions are downloaded to For Review.' : 'Live financial connections have not been configured.',
        ...importStatus,
        providers: provider ? [provider] : [],
        paths: [
          { id: 'bank-import', label: 'Statement import', status: 'admitted' },
          { id: 'gateway', label: provider?.label || 'Financial data gateway', status: provider?.status || 'not_configured' },
          {
            id: 'actionengine',
            label: 'ActionEngine connector service',
            status: 'not_configured',
          },
          {
            id: 'ai-extraction',
            label: 'AI receipt and bill extraction',
            status:
              (options.aiConfigured?.() ?? Boolean(process.env.BOOKS_LLM_API_KEY && process.env.BOOKS_LLM_BASE_URL))
                ? 'configured'
                : 'not_configured',
          },
          {
            id: 'email',
            label: 'Email and documents',
            status: mailbox.configured ? 'admitted' : 'not_configured',
          },
        ],
      });
    }
    if (action === 'audit.list') {
      const outcome = (p.outcome as string) || 'committed';
      if (outcome === 'failed' || outcome === 'replayed') {
        const query = core.knex!('TBOperationAttempt').where({ outcome });
        if (p.actor) query.where({ actor: p.actor });
        if (p.action) query.where({ action: p.action });
        if (p.record)
          query.where((builder) =>
            builder.where({ recordName: p.record }).orWhere({ schema: p.record }),
          );
        if (p.from) query.andWhere('created', '>=', p.from);
        if (p.to) query.andWhere('created', '<=', `${p.to}T23:59:59.999Z`);
        const rows = await query.orderBy('created', 'desc').limit(p.limit as number);
        return plain(rows.map((row) => ({ ...row, kind: 'attempt' })));
      }
      const query = core.knex!('TBAudit').select(
        'sequence',
        'id',
        'actor',
        'actorKind',
        'action',
        'created',
      );
      if (p.actor) query.where({ actor: p.actor });
      if (p.action) query.where({ action: p.action });
      if (p.from) query.andWhere('created', '>=', p.from);
      if (p.to) query.andWhere('created', '<=', `${p.to}T23:59:59.999Z`);
      return plain(await query.orderBy('sequence', 'desc').limit(p.limit as number));
    }
    if (action === 'period.list')
      return plain((await core.knex!('TBPeriodLock').orderBy('through', 'desc')).map(
        ({ bankEvidence, ...record }) => ({ ...record, bankEvidence: bankEvidence ? JSON.parse(bankEvidence) : null }),
      ));
    if (action.startsWith('user.') || action.startsWith('me.'))
      return plain(await dispatchIdentity(core.knex!, actor, action, p));
    const incomingEvidence = action === 'evidence.ingest' && actor.kind === 'agent' && actor.id === evidenceRelayId;
    if (!configured() && !incomingEvidence)
      throw new AppError(
        409,
        'setup_required',
        'Configure the company before using its books',
      );
    if (isWorkbookAction(action))
      return plain(await dispatchWorkbook(core.knex!, actor, action, p));
    if (action.startsWith('forecast.'))
      return plain(await dispatchForecast(core.knex!, action, p));
    if (action === 'bank.sync') {
      if (!bankFeed || !bankBatch)
        throw new AppError(409, 'bank_not_configured', 'A Plaid bank connection has not been configured.');
      return plain(await applyBankFeed(core.knex!, actor, bankFeed, bankBatch,
        actor === bankActor ? 'automatic' : 'manual'));
    }
    if (action === 'bank.import')
      return plain(await importBankLines(core.knex!, actor, p as never));
    if (action === 'bank.list') return plain(await listBankLines(core.knex!, p as never));
    if (action === 'bank.suggest')
      return plain(await suggestBankLine(core.knex!, p as { name: string }));
    if (action === 'bank.bill.list') {
      const rows = await bankBillCandidates(core.knex!, p as never);
      const candidates = [];
      for (const row of rows) {
        const bill = serialize(await load('PurchaseInvoice', row.name)) as { version: string };
        candidates.push({ ...row, expectedVersion: bill.version });
      }
      return plain({ candidates });
    }
    if (action === 'bank.match') return plain(await matchBankLine(core.knex!, p as never));
    if (action === 'bank.exclude')
      return plain(await excludeBankLine(core.knex!, p as never));
    if (action === 'bank.include')
      return plain(await includeBankLine(core.knex!, p as never));
    if (action === 'bank.add' || action === 'bank.bill.apply') {
      const poster = {
        async create(schema: string, data: Record<string, unknown>) {
          const row = (await dispatch(actor, 'document.create', {
            schema,
            data,
            idempotencyKey: `${p.idempotencyKey}-doc`,
          })) as { name?: string; version?: string; result?: { name: string; version: string } };
          const created = row.result || row;
          if (!created.name || !created.version)
            throw new AppError(500, 'invalid_state', 'Bank Add did not receive a created document');
          return { name: created.name, version: created.version };
        },
        async submit(schema: string, name: string, version: string) {
          await dispatch(actor, 'document.submit', {
            schema,
            name,
            expectedVersion: version,
            idempotencyKey: `${p.idempotencyKey}-sub`,
          });
        },
      };
      if (action === 'bank.bill.apply') {
        const bill = await load('PurchaseInvoice', p.billName as string);
        checkVersion(bill, p.expectedVersion);
        return plain(await applyBankBill(core.knex!, p as never, poster));
      }
      return plain(await addBankLine(core.knex!, actor, p as never, poster));
    }
    if (action === 'bank.reconciliations') return plain(await listReconciliations(core.knex!, p as never));
    if (action === 'bank.reconcile')
      return plain(await reconcileBank(core.knex!, actor, p as never));
    if (action === 'mail.poll') {
      return mailBatch
        ? plain(await saveMail(core.knex!, actor, mailBatch))
        : { disabled: true, polled: 0, stored: 0, skipped: 0 };
    }
    if (action === 'mail.list') return plain(await listMail(core.knex!, p as never));
    if (action === 'mail.intake.metrics') return plain(await intakeMetrics(core.knex!));
    if (action === 'mail.intake.list')
      return plain(await intakeStatus(core.knex!, p.limit as number, p.offset as number));
    if (action === 'mail.intake.original') return plain(await originalMail(core.knex!, p.messageId as string));
    if (action === 'mail.intake.retry') return plain(await requeueIntake(core.knex!, actor, p.messageId as string, true));
    if (action === 'expense.draft.sync') return plain(await enqueueUnprocessed(core.knex!, actor));
    if (action === 'expense.draft.extract') {
      if (!p.id) return plain(await enqueueUnprocessed(core.knex!, actor));
      const draft = await getExpenseDraft(core.knex!, actor, p.id as string);
      return plain(await requeueIntake(core.knex!, actor, draft.messageId));
    }
    if (action === 'expense.draft.list')
      return plain(await listExpenseDrafts(core.knex!, actor, p as never));
    if (action === 'expense.draft.linkBill') return plain(await linkExpenseToBill(core.knex!, actor, p as never));
    if (action === 'expense.draft.get')
      return plain(await getExpenseDraft(core.knex!, actor, p.id as string));
    if (action === 'expense.funding.get')
      return plain(await expenseFunding(core.knex!, actor));
    if (action === 'expense.funding.configure')
      return plain(await configureExpenseFunding(core.knex!, actor, p as never));
    if (action === 'expense.draft.preview')
      return plain(await previewExpenseDraft(core.knex!, actor, p.id as string));
    if (action === 'expense.draft.update')
      return plain(await updateExpenseDraft(core.knex!, actor, p as never));
    if (action === 'expense.draft.withdraw')
      return plain(await withdrawExpenseDraft(core.knex!, actor, p.id as string));
    if (action === 'expense.draft.reject')
      return plain(await rejectExpenseDraft(core.knex!, actor, p as never));
    if (action === 'expense.bill.rules') return plain(await billRules(core.knex!));
    if (action === 'expense.bill.rule.save') return plain(await saveBillRule(core.knex!, p as never));
    if (action === 'expense.bill.batch.list') return plain(await routineBillList(core.knex!, actor));
    if (action === 'expense.draft.accept' || action === 'expense.bill.batch.approve') {
      const poster = {
        async create(schema: string, data: Record<string, unknown>) {
          const row = (await dispatch(actor, 'document.create', {
            schema,
            data,
            idempotencyKey: `${p.idempotencyKey}-doc`,
          })) as { name?: string; version?: string };
          if (!row.name || !row.version)
            throw new AppError(500, 'invalid_state', 'Receipt Accept did not receive a created document');
          return { name: row.name, version: row.version };
        },
        async submit(schema: string, name: string, version: string) {
          await dispatch(actor, 'document.submit', {
            schema,
            name,
            expectedVersion: version,
            idempotencyKey: `${p.idempotencyKey}-sub`,
          });
        },
      };
      if (action === 'expense.bill.batch.approve')
        return plain(await approveRoutineBills(core.knex!, actor, p.selected as never, poster));
      return plain(await acceptExpenseDraft(core.knex!, actor, p as never, poster));
    }
    if (action === 'evidence.ingest')
      return plain(await ingestEvidence(core.knex!, actor, evidenceDir, p as never));
    if (action === 'evidence.list')
      return plain(await listEvidence(core.knex!, p as never));
    if (action === 'evidence.get')
      return plain(await getEvidence(core.knex!, evidenceDir, p.id as string));
    if (action === 'evidence.attach')
      return plain(await attachEvidence(core.knex!, actor, p as never));
    if (action === 'evidence.detach')
      return plain(await detachEvidence(core.knex!, p as never));
    if (action === 'migration.opening.preview' || action === 'migration.opening.post') {
      const preview = await openingPreview(core.knex!, p as never);
      if (action === 'migration.opening.preview') return plain(preview);
      if (preview.digest !== p.previewDigest)
        throw new AppError(409, 'stale_opening_preview', 'Preview the current opening balance file before posting');
      if (!preview.canPost)
        throw new AppError(409, 'opening_blocked', preview.issues.join('. '));
      const draft = (await dispatch(actor, 'document.create', {
        schema: 'JournalEntry',
        data: {
          entryType: 'Journal Entry',
          date: preview.date,
          userRemark: 'Opening trial balance · ' + preview.sourceLabel,
          accounts: preview.rows.map(({ account, debit, credit }) => ({ account, debit, credit })),
        },
      })) as { name: string; version: string };
      await dispatch(actor, 'document.submit', {
        schema: 'JournalEntry', name: draft.name, expectedVersion: draft.version,
      });
      return plain({
        journal: draft.name, date: preview.date, sourceLabel: preview.sourceLabel,
        rowCount: preview.rows.length, debit: preview.debit, credit: preview.credit,
        warnings: preview.warnings, digest: preview.digest,
      });
    }
    if (action === 'period.close') {
      const existing = await core.knex!('TBPeriodLock')
        .orderBy('through', 'desc')
        .first();
      if (existing && String(p.through) <= existing.through)
        throw new AppError(
          409,
          'period_already_locked',
          'The books are already closed through that date',
        );
      for (const name of writableSchemas.filter(
        (n) => fyo.schemaMap[n]?.isSubmittable,
      )) {
        const drafts = await core.knex!(name)
          .where({ submitted: 0 })
          .where('date', '<=', p.through as string)
          .first();
        if (drafts)
          throw new AppError(
            409,
            'drafts_in_period',
            `Resolve draft ${name} ${drafts.name} before closing the period`,
          );
      }
      const bankEvidence = await checkBankClose(core.knex!, actor, String(p.through), p.bankException as string | undefined);
      await core.knex!('TBPeriodLock').insert({
        bankEvidence: JSON.stringify(bankEvidence),
        through: p.through,
        reason: p.reason,
        actor: actor.id,
        created: now,
      });
      return plain({
        through: p.through,
        reason: p.reason,
        bankEvidence,
        actor: actor.id,
        created: now,
      });
    }
    if (action === 'period.year_end') {
      for (const name of writableSchemas.filter(
        (n) => fyo.schemaMap[n]?.isSubmittable,
      )) {
        const drafts = await core.knex!(name)
          .where({ submitted: 0 })
          .where('date', '<=', p.yearEnd as string)
          .first();
        if (drafts)
          throw new AppError(
            409,
            'drafts_in_period',
            `Resolve draft ${name} ${drafts.name} before closing the year`,
          );
      }
      const poster = {
        async create(schema: string, data: Record<string, unknown>) {
          const row = (await dispatch(actor, 'document.create', {
            schema,
            data,
            idempotencyKey: `${p.idempotencyKey}-doc`,
          })) as { name?: string; version?: string; result?: { name: string; version: string } };
          const created = row.result || row;
          if (!created.name || !created.version)
            throw new AppError(500, 'invalid_state', 'Year-end did not receive a created journal');
          return { name: created.name, version: created.version };
        },
        async submit(schema: string, name: string, version: string) {
          await dispatch(actor, 'document.submit', {
            schema,
            name,
            expectedVersion: version,
            idempotencyKey: `${p.idempotencyKey}-sub`,
          });
        },
      };
      return plain(
        await closeYear(
          core.knex!,
          actor,
          {
            yearEnd: p.yearEnd as string,
            reason: p.reason as string,
            fiscalYearEnd: fyo.singles.AccountingSettings?.fiscalYearEnd,
          },
          poster,
        ),
      );
    }
    if (action === 'document.list') {
      const schema = schemaFor(p.schema);
      const query = core.knex!(schema.name);
      if (p.search)
        query.where('name', 'like', `%${String(p.search).replace(/[\\%_]/g, '\\$&')}%`);
      const count = await query.clone().count({ count: '*' }).first();
      const data = await query
        .clone()
        .select('name')
        .orderBy(
          schema.fields.some((f) => f.fieldname === 'modified') ? 'modified' : 'name',
          'desc',
        )
        .limit(p.limit as number)
        .offset(p.offset as number);
      const records = [];
      for (const row of data)
        records.push(serialize(await load(schema.name, row.name)));
      return plain({
        records,
        total: Number(count?.count || 0),
        limit: p.limit,
        offset: p.offset,
      });
    }
    if (action === 'document.get') {
      schemaFor(p.schema);
      return serialize(await load(p.schema as string, p.name as string));
    }
    if (action.startsWith('document.')) {
      const schema = schemaFor(p.schema, true);
      let doc: Doc;
      if (action === 'document.create') {
        const data = validateData(schema, p.data as Record<string, unknown>);
        if (data.date != null) await locked(data.date);
        doc = fyo.doc.getNewDoc(schema.name, data as never);
        await locked(
          accountingDate(schema, doc as unknown as { [key: string]: unknown }),
        );
        await doc.sync();
      } else {
        doc = await load(schema.name, p.name as string);
        checkVersion(doc, p.expectedVersion);
        const yearEndClose =
          action === 'document.cancel' &&
          schema.name === 'JournalEntry' &&
          (await yearEndJournalNames(core.knex!)).includes(String(doc.name));
        if (!yearEndClose)
          await locked(
            accountingDate(schema, doc as unknown as { [key: string]: unknown }),
          );
        if (action === 'document.update') {
          if (doc.submitted || doc.cancelled)
            throw new AppError(
              409,
              'immutable_record',
              'Posted and cancelled records cannot be edited',
            );
          const data = validateData(
            schema,
            p.data as Record<string, unknown>,
            true,
            doc,
          );
          if (
            schema.name === 'Account' &&
            ['rootType', 'parentAccount', 'isGroup', 'accountType'].some(
              (k) => k in data && data[k] !== doc[k],
            ) &&
            (await core.knex!('AccountingLedgerEntry')
              .where({ account: doc.name })
              .first())
          )
            throw new AppError(
              409,
              'account_in_use',
              'Account structure cannot change after ledger entries exist',
            );
          await locked(
            accountingDate(schema, { ...doc, ...data } as { [key: string]: unknown }),
          );
          await doc.setAndSync(data as never);
          await locked(
            accountingDate(schema, doc as unknown as { [key: string]: unknown }),
          );
        } else if (action === 'document.submit') {
          if (!schema.isSubmittable || doc.submitted || doc.cancelled)
            throw new AppError(
              409,
              'invalid_state',
              'Only a draft accounting document can be posted',
            );
          if (schema.name === 'Payment') {
            const date = doc.date as Date;
            const paymentDate = date instanceof Date ? DateTime.fromJSDate(date).toISODate()! : String(date).slice(0, 10);
            const references = (doc.for ?? []) as Array<{ referenceType: string; referenceName: string }>;
            for (const ref of references) {
              if (ref.referenceType !== 'SalesInvoice' && ref.referenceType !== 'PurchaseInvoice')
                throw new AppError(400, 'invalid_payment_reference', 'Select an invoice or bill for the allocation');
              const invoice = await core.knex!(ref.referenceType).where({ name: ref.referenceName }).first();
              if (!invoice?.submitted || invoice.cancelled)
                throw new AppError(409, 'invalid_payment_reference', 'Allocate payments to an active posted invoice or bill');
              if (DateTime.fromISO(String(invoice.date)).toISODate()! > paymentDate)
                throw new AppError(409, 'invalid_payment_reference', 'A linked payment must be dated on or after the invoice');
              const control = (ref.referenceType === 'SalesInvoice') !== Boolean(invoice.returnAgainst)
                ? doc.account : doc.paymentAccount;
              if (invoice.account !== control)
                throw new AppError(409, 'invalid_payment_reference', 'Use the invoice control account for the allocation');
            }
          }
          await doc.submit();
        } else if (action === 'document.cancel') {
          if (!schema.isSubmittable || !doc.submitted || doc.cancelled)
            throw new AppError(
              409,
              'invalid_state',
              'Only a posted document can be cancelled',
            );
          await checkBankCancellation(core.knex!, schema.name, String(doc.name));
          if (schema.name === 'SalesInvoice' || schema.name === 'PurchaseInvoice') {
            const payment = await core.knex!('Payment as payment')
              .join('PaymentFor as allocation', 'allocation.parent', 'payment.name')
              .where({
                'allocation.referenceType': schema.name,
                'allocation.referenceName': doc.name,
                'payment.submitted': 1,
              })
              .where((query) => query.where('payment.cancelled', 0).orWhereNull('payment.cancelled'))
              .select('payment.name').orderBy('payment.name').first();
            if (payment)
              throw new AppError(409, 'invoice_has_payments',
                `Resolve posted Payment ${payment.name} before cancelling ${doc.name}`);
          }
          await doc.cancel();
          await resetBankLineAfterCancel(core.knex!, schema.name, String(doc.name));
          await resetYearEndAfterCancel(core.knex!, schema.name, String(doc.name));
        }
      }
      return serialize(doc);
    }
    if (action === 'report.export') {
      const report = (await dispatch(actor, 'report.run', p)) as {
        name: string;
        columns: { label: string; fieldname: string }[];
        rows: { cells: { value: string }[] }[];
      };
      const cell = (value: unknown) => {
        let text = String(value ?? '');
        if (/^[=+@\t\r]/.test(text) || /^-\D/.test(text)) text = "'" + text;
        return '"' + text.replaceAll('"', '""') + '"';
      };
      const lines = [
        report.columns.map((c) => cell(c.label || c.fieldname)).join(','),
        ...report.rows.map((r) => r.cells.map((c) => cell(c.value)).join(',')),
      ];
      return plain({
        filename: report.name + '.csv',
        mimeType: 'text/csv;charset=utf-8',
        content: lines.join('\r\n') + '\r\n',
      });
    }
    if (action === 'report.run') {
      if (isAgingReport(String(p.report)))
        return plain(await runAgingReport(core.knex!, p.report as keyof typeof agingTitles, p.filters as Record<string, unknown>, now));
      const Report = reportModels[p.report as keyof typeof reportModels];
      const report = new Report(fyo) as ReportFilterHost;
      await report.setDefaultFilters();
      report.filters = await report.getFilters();
      const filters = p.filters as Record<string, unknown>;
      const meta = new Set(
        (report.metaFilters ?? []).filter((name) => name in filters),
      );
      for (const key of meta) {
        await applyReportFilter(report, key, filters[key]);
        report.filters = await report.getFilters();
      }
      for (const [key, value] of Object.entries(filters)) {
        if (meta.has(key)) continue;
        await applyReportFilter(report, key, value);
      }
      assertReportWindow(report);
      if (p.report === 'ProfitAndLoss') {
        const names = new Set(await yearEndJournalNames(core.knex!));
        const host = report as { _setRawData?: () => Promise<void>; _rawData?: Array<{ referenceName?: string }> };
        const setRaw = host._setRawData?.bind(report);
        if (setRaw) {
          host._setRawData = async () => {
            await setRaw();
            host._rawData = (host._rawData || []).filter(
              (row) => !names.has(String(row.referenceName || '')),
            );
          };
        }
      }
      await report.updateData(undefined, true);
      // Books stores Check values as 0/1 after set(). Project them back to
      // the public boolean contract so these filters can be reused for export.
      const filterValues = { ...report.filterMap };
      for (const field of report.filters) {
        if (field.fieldtype === 'Check' && field.fieldname in filterValues)
          filterValues[field.fieldname] = Boolean(filterValues[field.fieldname]);
      }
      return plain({
        name: p.report,
        title: report.title,
        filters: report.filters,
        filterValues,
        columns: report.columns,
        rows: report.reportData,
        generatedAt: now,
      });
    }
    throw new AppError(404, 'action_unknown', 'Unknown operation');
  }
  async function recoverCache(committed: boolean) {
    try {
      await options.afterCommit?.();
      await resetCache();
      fyo!.auth.user = 'system:idle';
    } catch (error) {
      ready = false;
      if (!committed) stopping = true;
      console.error('Cache recovery failed', error);
    }
  }
  function asContext(context: Actor | ExecutionContext): ExecutionContext {
    return 'transport' in context ? context : executionContext(context, 'internal');
  }
  async function recordAttempt(entry: {
    context: ExecutionContext;
    action: Action;
    payload: Record<string, unknown>;
    requestHash: string;
    outcome: 'committed' | 'failed' | 'replayed';
    error?: unknown;
    receiptId?: string;
  }) {
    const code =
      entry.error && typeof entry.error === 'object' && 'code' in entry.error
        ? String((entry.error as { code?: string }).code || 'internal_error')
        : entry.error
          ? 'internal_error'
          : undefined;
    try {
      await db('TBOperationAttempt').insert({
        id: randomUUID(),
        requestId: entry.context.requestId,
        actor: entry.context.actor.id,
        actorKind: entry.context.actor.kind,
        transport: entry.context.transport,
        action: entry.action,
        schema: typeof entry.payload.schema === 'string' ? entry.payload.schema : null,
        recordName: typeof entry.payload.name === 'string' ? entry.payload.name : null,
        requestHash: entry.requestHash,
        outcome: entry.outcome,
        errorCode: code || null,
        receiptId: entry.receiptId || null,
        created: new Date().toISOString(),
      });
    } catch (error) {
      ready = false;
      console.error('Attempt record failed', error);
      if (entry.outcome === 'failed')
        throw new AppError(
          503,
          'recovery_required',
          'The accounting service could not record the attempt',
        );
    }
  }
  let authorize = options.authorize;
  let pollTimer: NodeJS.Timeout | undefined;
  const inboxActor: Actor = {
    id: 'system:inbox',
    role: 'admin',
    kind: 'agent',
    companyId,
  };
  const intake = createIntakeWorker(db, queued, inboxActor, evidenceDir, options.extractDocument);
  let activePoll: Promise<Json> | undefined;
  async function authorizedContext(context: Actor | ExecutionContext, action: Action) {
    let ctx = asContext(context);
    if (authorize && ctx.tokenHash) ctx = { ...ctx, actor: await authorize(ctx) };
    if (ctx.actor.companyId !== companyId)
      throw new AppError(403, 'company_forbidden', 'Company access denied');
    if (!visibleActions(ctx.actor).includes(action))
      throw new AppError(403, 'forbidden', 'Your role does not permit this operation');
    return ctx;
  }

  function execute(
    context: Actor | ExecutionContext, action: Action, payload: Record<string, unknown>,
    mailBatch?: Awaited<ReturnType<typeof fetchMail>>,
    bankBatch?: BankFeedBatch,
  ) {
    admit();
    return queued(async () => {
        waiting -= 1;
        await options.beforeWork?.();
        if (!ready)
          throw new AppError(503, 'recovery_required', 'The accounting service must be restarted before it can accept work');
        const ctx = await authorizedContext(context, action);
        const actor = ctx.actor;
        const parsed = payloads[action].safeParse(payload);
        if (!parsed.success) {
          const error = new AppError(
            400,
            'invalid_request',
            parsed.error.issues
              .map((i) => `${i.path.join('.')}: ${i.message}`)
              .join('; '),
          );
          if (writeActions.has(action))
            await recordAttempt({
              context: ctx,
              action,
              payload: (payload || {}) as Record<string, unknown>,
              requestHash: hash({ action, payload }),
              outcome: 'failed',
              error,
            });
          throw error;
        }
        const p = parsed.data as Record<string, unknown>;
        fyo!.auth.user = actor.id;
        if (!writeActions.has(action)) {
          try {
            return await dispatch(actor, action, p);
          } finally {
            fyo!.auth.user = 'system:idle';
          }
        }
        const requestHash = hash({ action, payload: p });
        const previous = await db('TBReceipt')
          .where({ actor: actor.id, idempotencyKey: p.idempotencyKey })
          .first();
        if (previous) {
          try {
            if (previous.requestHash !== requestHash) {
              const error = new AppError(
                409,
                'idempotency_conflict',
                'This request key was already used for a different operation',
              );
              await recordAttempt({
                context: ctx,
                action,
                payload: p,
                requestHash,
                outcome: 'failed',
                error,
              });
              throw error;
            }
            const replayed = JSON.parse(previous.response) as {
              result?: unknown;
              receipt?: { id?: string };
            };
            await recordAttempt({
              context: ctx,
              action,
              payload: p,
              requestHash,
              outcome: 'replayed',
              receiptId: replayed.receipt?.id,
            });
            return plain({
              ...replayed,
              result: storedResult(action, replayed.result),
            }) as Json;
          } finally {
            fyo!.auth.user = 'system:idle';
          }
        }
        let committed: unknown;
        try {
          committed = await db.transaction(async (trx) => {
            core.knex = trx;
            try {
              const result = await dispatch(actor, action, p, mailBatch, bankBatch);
              const receipt = {
                id: randomUUID(),
                actor: actor.id,
                actorKind: actor.kind,
                action,
                created: new Date().toISOString(),
              };
              const response = plain({ result, receipt });
              const retainedResult = storedResult(action, result);
              await trx('TBAudit').insert({
                ...receipt,
                request: canonical(auditRequest(action, p, requestHash)),
                result: canonical(retainedResult),
              });
              await trx('TBReceipt').insert({
                key: `v2:${hash([actor.id, p.idempotencyKey])}`,
                actor: actor.id,
                idempotencyKey: p.idempotencyKey,
                keyVersion: 2,
                requestHash,
                response: JSON.stringify({ result: retainedResult, receipt }),
                created: receipt.created,
              });
              await options.beforeCommit?.();
              return response;
            } finally {
              core.knex = db;
            }
          });
        } catch (error) {
          await recoverCache(false);
          await recordAttempt({
            context: ctx,
            action,
            payload: p,
            requestHash,
            outcome: 'failed',
            error,
          });
          throw error;
        }
        await recoverCache(true);
        const committedResponse = committed as { receipt?: { id?: string } };
        await recordAttempt({
          context: ctx,
          action,
          payload: p,
          requestHash,
          outcome: 'committed',
          receiptId: committedResponse.receipt?.id,
        });
        return committed as Json;
      });
  }

  async function syncBank(context: Actor | ExecutionContext, payload: Record<string, unknown>) {
    admit();
    const snapshot = await queued(async () => {
      waiting -= 1;
      const ctx = await authorizedContext(context, 'bank.sync');
      const input = payloads['bank.sync'].safeParse(payload);
      if (!bankFeed || !input.success || !configured() || !ready) return null;
      const previous = await db('TBReceipt').where({
        actor: ctx.actor.id, idempotencyKey: input.data.idempotencyKey,
      }).first('key');
      if (previous) return null;
      const checkpoint = await db('TBBankFeedSync').where({ source: bankFeed.key }).first('cursor');
      return { cursor: checkpoint?.cursor as string | undefined };
    });
    if (!bankFeed || !snapshot) return execute(context, 'bank.sync', payload);
    if (activeBankSync) throw new AppError(409, 'bank_sync_busy', 'Books is already syncing this bank.');
    activeBankSync = (async () => {
      try {
        const batch = await bankFeed.pull(snapshot.cursor);
        const result = await execute(context, 'bank.sync', payload, undefined, batch);
        bankSyncError = null;
        return result;
      } catch (error) {
        bankSyncError = error instanceof AppError && error.code === 'bank_reconnect_required'
          ? 'reconnect_required' : 'sync_failed';
        throw error;
      }
    })().finally(() => { activeBankSync = undefined; });
    return activeBankSync;
  }

  async function poll(context: Actor | ExecutionContext, payload: Record<string, unknown>) {
    admit();
    const replay = await queued(async () => {
      waiting -= 1;
      const ctx = await authorizedContext(context, 'mail.poll');
      const input = payloads['mail.poll'].safeParse(payload);
      if (!input.success) return true; // Let execute record the validation error.
      return Boolean(await db('TBReceipt').where({
        actor: ctx.actor.id, idempotencyKey: input.data.idempotencyKey,
      }).select('key').first());
    });
    if (!mailbox.configured || replay) return execute(context, 'mail.poll', payload);
    if (activePoll) throw new AppError(503, 'mail_busy', 'Books is already reading the mailbox');
    activePoll = (async () => {
      const cursor = mailbox.sourceKey
        ? await queued(() => db('TBMailCursor').where({ source: mailbox.sourceKey }).first())
        : undefined;
      const batch = await fetchMail(mailbox, cursor);
      const response = await execute(context, 'mail.poll', payload, batch);
      if (mailbox.acknowledge) {
        const pending = mailbox.sourceKey
          ? await queued(() => db('TBMailAck').where({ source: mailbox.sourceKey }).limit(100))
          : batch.acknowledgements;
        try {
          await mailbox.acknowledge(pending);
          if (mailbox.sourceKey && pending.length)
            await queued(() => db('TBMailAck').whereIn(['source', 'epoch', 'id'],
              pending.map(({ source, epoch, id }) => [source, epoch, id])).delete());
        } catch {
          console.error('Books mail acknowledgement will retry on the next poll');
        }
      }
      await intake.kick();
      void mailbox.sharedInbox?.flush().catch(() => console.error('Shared inbox delivery failed'));
      return response;
    })().finally(() => { activePoll = undefined; });
    return activePoll;
  }

  const intakeTimer = setInterval(() => {
    if (ready && configured() && !stopping) void intake.kick().catch(() => console.error('Books intake worker failed'));
  }, 2000);
  intakeTimer.unref();
  let bankTimer: NodeJS.Timeout | undefined;
  const engine: AccountingEngine = {
    setAuthorize(next) {
      authorize = next;
    },
    async call(context, action, payload) {
      if (action === 'mail.poll') return poll(context, payload);
      if (action === 'bank.sync') return syncBank(context, payload);
      const result = await execute(context, action, payload);
      if (configured() && (action === 'mail.intake.retry' || action === 'evidence.ingest' ||
          action === 'expense.draft.extract' || action === 'expense.draft.sync'))
        void intake.kick().catch(() => console.error('Books intake worker failed'));
      return result;
    },
    health() {
      return { ready, stopping };
    },
    probeReadiness() {
      admit();
      return queued(async () => {
        waiting -= 1;
        if (!ready || stopping) return false;
        await db.raw('SELECT 1 FROM sqlite_schema LIMIT 1');
        return true;
      });
    },
    verifyPassword(username, password) {
      admit();
      return queued(async () => {
        waiting -= 1;
        return verifyUserPassword(db, username, password, companyId);
      });
    },
    registerUser(input) {
      admit();
      return queued(async () => {
        waiting -= 1;
        return registerPublicUser(db, input, companyId);
      });
    },
    acceptInvitation(token, password, displayName) {
      admit();
      return queued(async () => {
        waiting -= 1;
        return acceptUserInvitation(db, token, password, displayName, companyId);
      });
    },
    requestPasswordReset(email, deliver) {
      admit();
      return queued(async () => {
        waiting -= 1;
        return requestPasswordReset(db, email, deliver);
      });
    },
    resetPasswordWithToken(token, password) {
      admit();
      return queued(async () => {
        waiting -= 1;
        return resetPasswordWithToken(db, token, password);
      });
    },
    lookupToken(tokenHash) {
      return lookupStoredToken(db, tokenHash, companyId);
    },
    async close() {
      stopping = true;
      if (pollTimer) clearInterval(pollTimer);
      if (bankTimer) clearTimeout(bankTimer);
      await activeBankSync?.catch(() => {});
      clearInterval(intakeTimer);
      await activePoll?.catch(() => {});
      await intake.close().catch(() => {});
      await queued(async () => {
        try {
          await fyo!.close();
        } finally {
          await release?.();
        }
      });
    },
  };
  const pollIntervalMs = options.pollIntervalMs ?? 0;
  if (pollIntervalMs > 0 && mailbox.configured) {
    pollTimer = setInterval(() => {
      void engine
        .call(inboxActor, 'mail.poll', {
          idempotencyKey: `mail.poll:${randomUUID()}`,
        })
        .catch((error) =>
          console.error('mail.poll failed', (error as Error).message),
        );
    }, pollIntervalMs);
    pollTimer.unref();
  }
  if (bankFeed && bankSyncIntervalMs > 0) {
    const runBankSync = async () => {
      if (stopping) return;
      try {
        const last = await queued(() => db('TBBankFeedSync').where({ source: bankFeed.key }).first('syncedAt'));
        if (!last || Date.now() - Date.parse(last.syncedAt) >= bankSyncIntervalMs)
          await engine.call(bankActor, 'bank.sync', { idempotencyKey: `bank.sync:${randomUUID()}` });
      } catch {
        console.error('Scheduled Books bank sync did not complete');
      } finally {
        if (!stopping) {
          bankTimer = setTimeout(runBankSync, Math.min(bankSyncIntervalMs, 5 * 60 * 1000));
          bankTimer.unref();
        }
      }
    };
    bankTimer = setTimeout(runBankSync, 1000);
    bankTimer.unref();
  }
  return engine;
}
