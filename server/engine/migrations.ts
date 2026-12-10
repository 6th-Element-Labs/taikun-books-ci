import { chmod, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import Database from 'better-sqlite3';
import { AppError, Role, groupsFromRole, parseGroups } from '../contracts';
import {
  credentialIssuanceActions,
  issuedSecretFields,
  passwordActions,
  passwordFields,
} from './credential-audit';
import schemaVersion from '../../scripts/taikun/service-schema-version.json';

export const SERVICE_SCHEMA_VERSION = schemaVersion.version;

function checksumOf(name: string) {
  return createHash('sha256').update(name).digest('hex');
}

const MIGRATIONS = [
  {
    version: 1,
    name: 'service-ledger',
    checksum: checksumOf('e3-v1-service-ledger'),
    changesData: false,
    apply: async () => {},
  },
  {
    version: 2,
    name: 'receipt-composite-keys',
    checksum: checksumOf('e3-v2-receipt-composite-keys'),
    changesData: true,
    apply: applyReceiptCompositeKeys,
  },
  {
    version: 3,
    name: 'operation-attempts',
    checksum: checksumOf('e4-v3-operation-attempts'),
    changesData: false,
    apply: applyOperationAttempts,
  },
  {
    version: 4,
    name: 'bank-lines',
    checksum: checksumOf('b1-v4-bank-lines'),
    changesData: false,
    apply: applyBankLines,
  },
  {
    version: 5,
    name: 'bank-reconcile',
    checksum: checksumOf('b3-v5-bank-reconcile'),
    changesData: false,
    apply: applyBankReconcile,
  },
  {
    version: 6,
    name: 'year-end',
    checksum: checksumOf('ye1-v6-year-end'),
    changesData: false,
    apply: applyYearEnd,
  },
  {
    version: 7,
    name: 'documents-email',
    checksum: checksumOf('d1-v7-documents-email'),
    changesData: false,
    apply: applyDocuments,
  },
  {
    version: 8,
    name: 'users-logins',
    checksum: checksumOf('u1-v8-users-logins'),
    changesData: false,
    apply: applyUsers,
  },
  {
    version: 9,
    name: 'user-groups',
    checksum: checksumOf('u2-v9-user-groups-last-login'),
    changesData: false,
    apply: applyUserGroups,
  },
  {
    version: 10,
    name: 'password-reset',
    checksum: checksumOf('u3-v10-password-reset'),
    changesData: false,
    apply: applyPasswordReset,
  },
  {
    version: 11,
    name: 'expense-drafts',
    checksum: checksumOf('r1-v11-expense-drafts'),
    changesData: false,
    apply: applyExpenseDrafts,
  },
  {
    version: 12,
    name: 'forecast-scenarios',
    checksum: checksumOf('f1-v12-forecast-scenarios'),
    changesData: false,
    apply: async (db: Knex) => {
      if (await db.schema.hasTable('TBForecastScenario')) return;
      await db.schema.createTable('TBForecastScenario', (table) => {
        table.string('id').primary();
        table.string('name').notNullable();
        table.string('startMonth').notNullable();
        table.integer('months').notNullable();
        table.integer('version').notNullable();
        table.text('drivers').notNullable();
        table.string('baseId').references('id').inTable('TBForecastScenario');
        table.integer('baseVersion');
        table.text('frozenForecast');
        table.string('frozenAt');
        table.string('updatedAt').notNullable();
      });
    },
  },
  {
    version: 13,
    name: 'planning-workbooks',
    checksum: checksumOf('f2-v13-planning-workbooks'),
    changesData: false,
    apply: async (db: Knex) => {
      if (await db.schema.hasTable('TBPlanningWorkbook')) return;
      await db.schema.createTable('TBPlanningWorkbook', (table) => {
        table.string('id').primary();
        table.string('name').notNullable();
        table.integer('version').notNullable();
        table.text('snapshot').notNullable();
        table.string('sourceFilename');
        table.string('baseId').references('id').inTable('TBPlanningWorkbook');
        table.integer('baseVersion');
        table.string('updatedAt').notNullable();
      });
    },
  },
  {
    version: 14,
    name: 'planning-actuals-and-versions',
    checksum: checksumOf('f3-v14-planning-actuals-and-versions'),
    changesData: false,
    apply: async (db: Knex) => {
      if (!await db.schema.hasTable('TBPlanningMapping'))
        await db.schema.createTable('TBPlanningMapping', (table) => {
          table.string('id').primary().references('id').inTable('TBPlanningWorkbook');
          table.integer('version').notNullable();
          table.text('mapping').notNullable();
        });
      if (!await db.schema.hasTable('TBPlanningRevision'))
        await db.schema.createTable('TBPlanningRevision', (table) => {
          table.string('id').references('id').inTable('TBPlanningWorkbook').notNullable();
          table.integer('version').notNullable();
          table.string('name').notNullable();
          table.text('snapshot').notNullable();
          table.string('actor');
          table.string('actorKind');
          table.string('reason').notNullable();
          table.string('created').notNullable();
          table.primary(['id', 'version']);
        });
      if (!await db.schema.hasTable('TBPlanningApproval'))
        await db.schema.createTable('TBPlanningApproval', (table) => {
          table.increments('sequence');
          table.string('root').references('id').inTable('TBPlanningWorkbook').notNullable();
          table.string('id').notNullable();
          table.integer('version').notNullable();
          table.foreign(['id', 'version']).references(['id', 'version']).inTable('TBPlanningRevision');
          table.string('kind').notNullable();
          table.string('effectiveMonth').notNullable();
          table.text('projection').notNullable();
          table.string('actor').notNullable();
          table.string('created').notNullable();
          table.index(['root', 'kind', 'effectiveMonth', 'sequence']);
        });
      if (!await db.schema.hasTable('TBPlanningExplanation'))
        await db.schema.createTable('TBPlanningExplanation', (table) => {
          table.string('root').references('id').inTable('TBPlanningWorkbook').notNullable();
          table.string('month').notNullable();
          table.string('line').notNullable();
          table.string('actor').notNullable();
          table.text('explanation').notNullable();
          table.integer('version').notNullable();
          table.string('created').notNullable();
          table.primary(['root', 'month', 'line']);
        });
      if (!await db.schema.hasTable('TBPlanningRoll'))
        await db.schema.createTable('TBPlanningRoll', (table) => {
          table.string('id').primary().references('id').inTable('TBPlanningWorkbook');
          table.string('through').notNullable();
        });
    },
  },
  {
    version: 15,
    name: 'redact-credential-history',
    checksum: checksumOf('v15-redact-credential-history'),
    changesData: true,
    apply: redactCredentialHistory,
  },
  {
    version: 16,
    name: 'bank-close-evidence',
    checksum: checksumOf('v16-bank-close-evidence'),
    apply: async (db: Knex) => {
      if (!(await db.schema.hasColumn('TBBankReconcile', 'evidence')))
        await db.schema.alterTable('TBBankReconcile', (table) => table.text('evidence'));
      if (!(await db.schema.hasColumn('TBPeriodLock', 'bankEvidence')))
        await db.schema.alterTable('TBPeriodLock', (table) => table.text('bankEvidence'));
    },
  },
  {
    version: 17,
    name: 'company-receipt-funding',
    checksum: checksumOf('v17-company-receipt-funding'),
    apply: async (db: Knex) => {
      if (!(await db.schema.hasTable('TBExpenseFunding'))) {
        await db.schema.createTable('TBExpenseFunding', (table) => {
          table.string('kind').primary();
          table.string('account').notNullable();
        });
        // Retain the historical default only for databases with the existing loan account.
        const legacy = await db('Account').where({
          name: 'Shareholder Loan – S. Ridder', rootType: 'Liability', isGroup: 0,
        }).first();
        if (legacy) await db('TBExpenseFunding').insert({ kind: 'ownerAdvance', account: legacy.name });
      }
      if (!(await db.schema.hasColumn('TBExpenseDraft', 'funding')))
        await db.schema.alterTable('TBExpenseDraft', (table) => {
          table.string('funding');
          table.text('approval');
        });
    },
  },
  {
    version: 18,
    name: 'verified-book-sign-in',
    checksum: checksumOf('v18-verified-book-sign-in'),
    apply: async (db: Knex) => {
      if (!(await db.schema.hasColumn('TBUser', 'emailVerifiedAt')))
        await db.schema.alterTable('TBUser', (table) => {
          table.string('emailVerifiedAt');
          table.string('authVersion');
        });
      if (!(await db.schema.hasColumn('TBPasswordReset', 'requestedEmail')))
        await db.schema.alterTable('TBPasswordReset', (table) => table.string('requestedEmail'));
    },
  },
  {
    version: 19,
    name: 'invoice-payment-due-date',
    checksum: checksumOf('v19-invoice-payment-due-date'),
    // The inherited schema adapter adds nullable due dates during openEngine.
    apply: async () => {},
  },
  {
    version: 20,
    name: 'forwarded-vendor-bills',
    checksum: checksumOf('v20-forwarded-vendor-bills'),
    apply: async (db: Knex) => {
      const columns = await columnNames(db, 'TBExpenseDraft');
      const missing = ['documentKind', 'invoiceNumber', 'dueDate'].filter((column) => !columns.includes(column));
      if (missing.length)
        await db.schema.alterTable('TBExpenseDraft', (table) => {
          for (const column of missing) table.string(column);
        });
      if (!await db.schema.hasTable('TBMailEvidence'))
        await db.schema.createTable('TBMailEvidence', (table) => {
          table.string('messageId').notNullable();
          table.string('evidenceId').notNullable().references('id').inTable('TBEvidence');
          table.primary(['messageId', 'evidenceId']);
        });
    },
  },
  {
    version: 21,
    name: 'recoverable-document-intake',
    checksum: checksumOf('v21-recoverable-document-intake'),
    apply: async (db: Knex) => {
      if (!await db.schema.hasTable('TBMailIntake')) await db.schema.createTable('TBMailIntake', (table) => {
        table.string('messageId').primary().references('messageId').inTable('TBMailMessage');
        table.binary('raw');
        table.string('actor').notNullable();
        table.string('state').notNullable();
        table.integer('attempts').notNullable().defaultTo(0);
        table.string('available').notNullable();
        table.string('updated').notNullable();
        table.string('error');
        table.string('expectedUpdated');
        table.index(['state', 'available']);
      });
      if (!await db.schema.hasTable('TBBookIdentity'))
        await db.schema.createTable('TBBookIdentity', (table) => {
          table.string('name').primary();
          table.string('companyId').notNullable();
        });
      if (!await db.schema.hasTable('TBMailCursor'))
        await db.schema.createTable('TBMailCursor', (table) => {
          table.string('source').primary();
          table.string('epoch').notNullable();
          table.string('uid').notNullable();
        });
      if (!await db.schema.hasTable('TBMailAck'))
        await db.schema.createTable('TBMailAck', (table) => {
          table.string('source').notNullable();
          table.string('epoch').notNullable();
          table.string('id').notNullable();
          table.primary(['source', 'epoch', 'id']);
        });
      if (!await db.schema.hasTable('TBBillRule'))
        await db.schema.createTable('TBBillRule', (table) => {
          table.string('supplier').primary();
          table.string('category').notNullable();
          table.string('maximum').notNullable();
          table.string('updated').notNullable();
        });
    },
  },
  {
    version: 22,
    name: 'plaid-bank-feed',
    checksum: checksumOf('v22-plaid-bank-feed'),
    changesData: false,
    apply: async (db: Knex) => {
      if (!await db.schema.hasTable('TBBankFeedSync'))
        await db.schema.createTable('TBBankFeedSync', (table) => {
          table.string('source').primary();
          table.text('cursor').notNullable();
          table.string('syncedAt').notNullable();
          table.string('trigger').notNullable();
        });
      const columns = await columnNames(db, 'TBBankLine');
      const missing = ['feedSource', 'feedIssue'].filter((column) => !columns.includes(column));
      if (missing.length)
        await db.schema.alterTable('TBBankLine', (table) => {
          for (const column of missing) table.string(column);
        });
      await db.raw('CREATE INDEX IF NOT EXISTS TBBankLine_account_date_amount ON TBBankLine (bankAccount, date, amount)');

    },
  },
  {
    version: 23,
    name: 'model-usage',
    checksum: checksumOf('v23-model-usage'),
    changesData: false,
    apply: async (db: Knex) => {
      const columns = await columnNames(db, 'TBLlmCall');
      const missing = ['workflow', 'runId', 'costSource'].filter((column) => !columns.includes(column));
      if (missing.length)
        await db.schema.alterTable('TBLlmCall', (table) => {
          for (const column of missing) table.string(column);
        });
      await db.raw('CREATE INDEX IF NOT EXISTS TBLlmCall_created ON TBLlmCall(created)');
    },
  },
] as const;

class MigrationError extends AppError {
  constructor(message: string) {
    super(503, 'recovery_required', message);
  }
}

async function columnNames(db: Knex, table: string): Promise<string[]> {
  const info = (await db.raw(`PRAGMA table_info(${table})`)) as Array<{
    name: string;
  }>;
  return info.map((row) => row.name);
}

function parseLegacyReceipt(row: { key: string; response: string }) {
  let actor: unknown;
  try {
    actor = JSON.parse(row.response)?.receipt?.actor;
  } catch {
    throw new MigrationError(`Malformed receipt row cannot be migrated: ${row.key}`);
  }
  if (typeof actor !== 'string' || !actor) {
    throw new MigrationError(`Malformed receipt row cannot be migrated: ${row.key}`);
  }
  const prefix = `${actor}:`;
  if (!row.key.startsWith(prefix) || row.key.length <= prefix.length) {
    throw new MigrationError(`Ambiguous receipt row cannot be migrated: ${row.key}`);
  }
  return {
    actor,
    idempotencyKey: row.key.slice(prefix.length),
    keyVersion: 1,
  };
}

async function assertUpstreamPatches(db: Knex) {
  if (!(await db.schema.hasTable('PatchRun'))) return;
  const failed = await db('PatchRun').where('failed', 1).first();
  if (failed) {
    throw new MigrationError(
      `Upstream patch ${failed.name} failed. Repair that PatchRun row before opening this company file.`,
    );
  }
}

async function ensureLedger(db: Knex) {
  if (await db.schema.hasTable('TBMigration')) return;
  await db.schema.createTable('TBMigration', (table) => {
    table.integer('version').primary();
    table.string('name').notNullable();
    table.string('checksum').notNullable();
    table.string('applied').notNullable();
  });
}

async function assertCompatible(db: Knex) {
  const applied = (await db('TBMigration')
    .select('version', 'name', 'checksum')
    .orderBy('version')) as Array<{
    version: number;
    name: string;
    checksum: string;
  }>;
  const latest = Number(applied.at(-1)?.version ?? 0);
  if (latest > SERVICE_SCHEMA_VERSION) {
    throw new MigrationError(
      `This company file uses unsupported service schema version ${latest}`,
    );
  }
  for (const row of applied) {
    const version = Number(row.version);
    const expected = MIGRATIONS.find((migration) => migration.version === version);
    if (!expected) {
      throw new MigrationError(
        `This company file uses unsupported service schema version ${version}`,
      );
    }
    if (expected.checksum !== row.checksum) {
      throw new MigrationError(
        `The service migration checksum for version ${row.version} does not match this software`,
      );
    }
  }
  return applied;
}

async function applyReceiptCompositeKeys(db: Knex) {
  const columns = await columnNames(db, 'TBReceipt');
  if (!columns.includes('actor')) {
    await db.schema.alterTable('TBReceipt', (table) => {
      table.string('actor');
      table.string('idempotencyKey');
      table.integer('keyVersion');
    });
  }
  const rows = (await db('TBReceipt').select('key', 'response', 'actor')) as Array<{
    key: string;
    response: string;
    actor?: string | null;
  }>;
  for (const row of rows) {
    if (row.actor) continue;
    const parsed = parseLegacyReceipt(row);
    await db('TBReceipt').where({ key: row.key }).update(parsed);
  }
  await db.raw(
    'CREATE UNIQUE INDEX IF NOT EXISTS TBReceipt_actor_idempotency ON TBReceipt(actor, idempotencyKey)',
  );
}

async function applyBankLines(db: Knex) {
  if (await db.schema.hasTable('TBBankLine')) return;
  await db.schema.createTable('TBBankLine', (table) => {
    table.string('name').primary();
    table.string('bankAccount').notNullable();
    table.string('date').notNullable();
    table.string('amount').notNullable();
    table.string('payee');
    table.string('memo');
    table.string('sourceFingerprint').notNullable().unique();
    table.string('sourceLabel');
    table.text('raw');
    table.string('status').notNullable();
    table.string('documentSchema');
    table.string('documentName');
    table.string('excludeReason');
    table.string('created').notNullable();
    table.string('actor').notNullable();
  });
}

async function applyBankReconcile(db: Knex) {
  if (await db.schema.hasTable('TBBankReconcile')) return;
  await db.schema.createTable('TBBankReconcile', (table) => {
    table.string('name').primary();
    table.string('bankAccount').notNullable();
    table.string('statementDate').notNullable();
    table.string('beginningBalance').notNullable();
    table.string('endingBalance').notNullable();
    table.text('lineNames').notNullable();
    table.string('actor').notNullable();
    table.string('created').notNullable();
  });
}

async function applyYearEnd(db: Knex) {
  if (await db.schema.hasTable('TBYearEnd')) return;
  await db.schema.createTable('TBYearEnd', (table) => {
    table.string('yearEnd').primary();
    table.string('journalName').notNullable();
    table.string('actor').notNullable();
    table.string('created').notNullable();
  });
}

async function applyUsers(db: Knex) {
  if (!(await db.schema.hasTable('TBUser'))) {
    await db.schema.createTable('TBUser', (table) => {
      table.string('id').primary();
      table.string('email').unique();
      table.string('displayName').notNullable();
      table.string('role').notNullable();
      table.string('passwordHash').notNullable();
      table.integer('disabled').notNullable();
      table.string('created').notNullable();
    });
  }
  if (!(await db.schema.hasTable('TBInvitation'))) {
    await db.schema.createTable('TBInvitation', (table) => {
      table.string('id').primary();
      table.string('email').notNullable();
      table.string('username').notNullable();
      table.string('role').notNullable();
      table.string('tokenHash').notNullable().unique();
      table.string('expires').notNullable();
      table.string('acceptedAt');
      table.string('invitedBy').notNullable();
      table.string('created').notNullable();
    });
  }
  if (!(await db.schema.hasTable('TBUserToken'))) {
    await db.schema.createTable('TBUserToken', (table) => {
      table.string('id').primary();
      table.string('userId').notNullable();
      table.string('label').notNullable();
      table.string('tokenHash').notNullable().unique();
      table.string('role').notNullable();
      table.string('kind').notNullable();
      table.string('created').notNullable();
      table.string('revoked');
    });
  }
}

async function applyExpenseDrafts(db: Knex) {
  if (!(await db.schema.hasTable('TBExpenseDraft'))) {
    await db.schema.createTable('TBExpenseDraft', (table) => {
      table.string('id').primary();
      table.string('messageId').unique();
      table.string('evidenceId');
      table.string('ownerUserId').index();
      table.string('status').notNullable();
      table.string('vendor');
      table.string('date');
      table.string('total');
      table.string('currency');
      table.string('tax');
      table.text('summary');
      table.string('paidWithHint');
      table.string('howPaid');
      table.float('confidence');
      table.string('suggestedAccount');
      table.string('duplicateOf');
      table.string('rejectReason');
      table.string('postedSchema');
      table.string('postedName');
      table.string('created').notNullable();
      table.string('updated').notNullable();
    });
  }
  if (!(await db.schema.hasTable('TBLlmCall'))) {
    await db.schema.createTable('TBLlmCall', (table) => {
      table.string('id').primary();
      table.string('messageId');
      table.string('model');
      table.string('promptHash');
      table.integer('tokens');
      table.string('cost');
      table.integer('latencyMs');
      table.string('outcome');
      table.string('created').notNullable();
    });
  }
}

async function applyPasswordReset(db: Knex) {
  if (await db.schema.hasTable('TBPasswordReset')) return;
  await db.schema.createTable('TBPasswordReset', (table) => {
    table.string('id').primary();
    table.string('userId').notNullable().index();
    table.string('tokenHash').notNullable().unique();
    table.string('expires').notNullable();
    table.string('usedAt').notNullable();
    table.string('created').notNullable();
  });
}

async function applyUserGroups(db: Knex) {
  if (!(await db.schema.hasTable('TBUser'))) return;
  const cols = await columnNames(db, 'TBUser');
  if (!cols.includes('groups')) {
    await db.schema.alterTable('TBUser', (table) => {
      table.text('groups');
    });
  }
  if (!cols.includes('lastLogin')) {
    await db.schema.alterTable('TBUser', (table) => {
      table.string('lastLogin');
    });
  }
  const rows = (await db('TBUser').select('id', 'role', 'groups')) as Array<{
    id: string;
    role: Role;
    groups: string | null;
  }>;
  for (const row of rows) {
    if (parseGroups(row.groups).length) continue;
    await db('TBUser')
      .where({ id: row.id })
      .update({ groups: JSON.stringify(groupsFromRole(row.role)) });
  }
}

async function applyDocuments(db: Knex) {
  if (!(await db.schema.hasTable('TBMailMessage'))) {
    await db.schema.createTable('TBMailMessage', (table) => {
      table.string('messageId').primary();
      table.string('subject');
      table.string('fromAddr');
      table.string('toAddr');
      table.string('received').notNullable();
      table.text('extractedText');
      table.string('actor').notNullable();
      table.string('created').notNullable();
    });
  }
  if (!(await db.schema.hasTable('TBEvidence'))) {
    await db.schema.createTable('TBEvidence', (table) => {
      table.string('id').primary();
      table.string('sha256').notNullable().unique();
      table.string('filename').notNullable();
      table.string('mimeType');
      table.integer('bytes').notNullable();
      table.text('extractedText');
      table.string('messageId');
      table.string('actor').notNullable();
      table.string('created').notNullable();
    });
  }
  if (!(await db.schema.hasTable('TBEvidenceLink'))) {
    await db.schema.createTable('TBEvidenceLink', (table) => {
      table.string('id').primary();
      table.string('evidenceId').notNullable();
      table.string('schema').notNullable();
      table.string('recordName').notNullable();
      table.string('actor').notNullable();
      table.string('created').notNullable();
      table.unique(['evidenceId', 'schema', 'recordName']);
    });
  }
}

async function applyOperationAttempts(db: Knex) {
  if (await db.schema.hasTable('TBOperationAttempt')) return;
  await db.schema.createTable('TBOperationAttempt', (table) => {
    table.string('id').primary();
    table.string('requestId');
    table.string('actor');
    table.string('actorKind');
    table.string('transport');
    table.string('action');
    table.string('schema');
    table.string('recordName');
    table.string('requestHash');
    table.string('outcome');
    table.string('errorCode');
    table.string('receiptId');
    table.string('created');
  });
}

async function redactCredentialHistory(trx: Knex) {
  await trx.raw('PRAGMA secure_delete=ON');
  const without = (column: string, paths: string[]) => {
    const parameters = paths.map(() => '?').join(', ');
    return trx.raw(`json_remove(??, ${parameters})`, [column, ...paths]);
  };
  await trx('TBAudit').whereIn('action', [...passwordActions]).update({
    request: without('request', passwordFields.map((field) => '$.' + field)),
  });
  await trx('TBAudit').whereIn('action', [...credentialIssuanceActions]).update({
    result: without('result', issuedSecretFields.map((field) => '$.' + field)),
  });
  const replayPaths = issuedSecretFields.map((field) => '$.result.' + field);
  await trx('TBReceipt')
    .where((query) => {
      for (const path of replayPaths) {
        query.orWhereRaw('json_type(response, ?) IS NOT NULL', [path]);
      }
    })
    .update({
      response: trx.raw(
        "json_set(?, '$.result.secretDisclosed', json('false'))",
        [without('response', replayPaths)],
      ),
    });
}

async function backupBeforeDataChange(db: Knex, dbPath: string, version: number) {
  await db.raw('PRAGMA wal_checkpoint(FULL)');
  const dest = `${dbPath}.pre-migrate-${version}`;
  const live = new Database(dbPath, { fileMustExist: true });
  try {
    await live.backup(dest);
  } catch (error) {
    await unlink(dest).catch(() => {});
    throw error;
  } finally {
    live.close();
  }
  let copy: Database | undefined;
  try {
    copy = new Database(dest, { readonly: true, fileMustExist: true });
    const ok = copy.pragma('integrity_check', { simple: true });
    if (ok !== 'ok') {
      throw new MigrationError('The pre-migration backup failed its integrity check');
    }
    if (!copy.prepare('SELECT key FROM TBReceipt LIMIT 1').get()) {
      throw new MigrationError('The pre-migration backup is missing receipt data');
    }
    copy.close();
    copy = undefined;
    await chmod(dest, 0o600);
  } catch (error) {
    copy?.close();
    await unlink(dest).catch(() => {});
    throw error;
  }
}

async function receiptCount(db: Knex) {
  const row = (await db('TBReceipt').count({ n: '*' }).first()) as
    { n?: number | string } | undefined;
  return Number(row?.n || 0);
}

export async function applyServiceMigrations(db: Knex, dbPath: string) {
  await assertUpstreamPatches(db);
  const hasLedger = await db.schema.hasTable('TBMigration');
  const applied = hasLedger ? await assertCompatible(db) : [];
  const appliedVersions = new Set(applied.map((row) => Number(row.version)));
  const hasReceipts = await db.schema.hasTable('TBReceipt');
  const columns = hasReceipts ? await columnNames(db, 'TBReceipt') : [];
  const legacy = hasReceipts && !appliedVersions.has(2) && !columns.includes('actor');
  if (legacy) {
    const rows = (await db('TBReceipt').select('key', 'response')) as Array<{
      key: string;
      response: string;
    }>;
    for (const row of rows) parseLegacyReceipt(row);
  }
  await ensureLedger(db);
  const pending = MIGRATIONS.filter(
    (migration) => !appliedVersions.has(migration.version),
  );
  if (!pending.length) return;
  const dataChange = pending.find((migration) => migration.changesData);
  if (dataChange && hasReceipts && dbPath !== ':memory:' && (await receiptCount(db))) {
    await backupBeforeDataChange(db, dbPath, dataChange.version);
  }
  await db.transaction(async (trx) => {
    for (const migration of pending) {
      await migration.apply(trx);
      await trx('TBMigration').insert({
        version: migration.version,
        name: migration.name,
        checksum: migration.checksum,
        applied: new Date().toISOString(),
      });
    }
  });
  if (hasReceipts && pending.some((migration) => migration.apply === redactCredentialHistory)) {
    await db.raw('PRAGMA wal_checkpoint(TRUNCATE)');
  }
}
