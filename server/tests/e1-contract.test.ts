import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createEngine } from '../engine.cjs';
import {
  AccountingEngine,
  Actor,
  actions,
  adminActions,
  classifyError,
  executionContext,
  Json,
  writeActions,
} from '../contracts';
import { createApplication } from '../application';
import { addCredential, ensureCredentials } from '../auth';

const admin: Actor = {
  id: 'test:admin',
  role: 'admin',
  kind: 'human',
  companyId: 'taikun',
};
const bookkeeper: Actor = {
  id: 'test:agent',
  role: 'bookkeeper',
  kind: 'agent',
  companyId: 'taikun',
};
const reader: Actor = {
  id: 'test:reader',
  role: 'reader',
  kind: 'human',
  companyId: 'taikun',
};
const setup = {
  companyName: 'Test Company',
  fullname: 'Test Admin',
  email: 'test@example.com',
  bankName: 'Test Bank',
  fiscalYearStart: '2026-01-01',
  fiscalYearEnd: '2026-12-31',
  idempotencyKey: 'e1-setup',
};
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const toolName = (action: string) => 'books_' + action.replaceAll('.', '_');
const admittedActions = [...actions];
const readerActions = admittedActions.filter(
  (action) =>
    (!writeActions.has(action) || action.startsWith('me.')) &&
    !adminActions.has(action) && action !== 'mail.intake.original',
);
const bookkeeperActions = admittedActions.filter(
  (action) => !adminActions.has(action),
);
const writableSchemas = [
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
];
const readableSchemas = [
  ...writableSchemas,
  'AccountingLedgerEntry',
  'Currency',
  'NumberSeries',
  'UOM',
  'PaymentMethod',
];
const admittedReports = [
  'GeneralLedger',
  'TrialBalance',
  'ProfitAndLoss',
  'BalanceSheet',
  'AgedReceivables',
  'AgedPayables',
];

type Contract = {
  capabilities?: {
    actions: string[];
    schemas: { read: string[]; write: string[] };
    reports: string[];
  };
  paths: Record<string, unknown>;
};

async function freePort() {
  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
    probe.on('error', reject);
  });
}

async function listen(
  engine: AccountingEngine,
  authFile: string,
): Promise<{ base: string; server: Server }> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const app = createApplication({
    engine,
    authFile,
    webDir: path.resolve('web'),
    origin,
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
  return { base: origin, server };
}

async function closeServer(server: Server) {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

function publicError(body: unknown) {
  const error = (body as { error?: Record<string, unknown> }).error;
  assert.ok(error, 'missing public error object');
  assert.equal(typeof error.code, 'string');
  assert.equal(typeof error.message, 'string');
  assert.match(String(error.requestId), uuid);
  return error as { code: string; message: string; requestId: string };
}

test('execution context is server-owned and never taken from a payload', () => {
  const forgedId = 'forged';
  const ctx = executionContext(admin, 'http');
  assert.equal(ctx.actor.id, 'test:admin');
  assert.equal(ctx.actor.role, 'admin');
  assert.equal(ctx.actor.companyId, 'taikun');
  assert.equal(ctx.transport, 'http');
  assert.match(ctx.requestId, uuid);
  assert.notEqual(ctx.actor.id, forgedId);
  const other = executionContext(reader, 'mcp');
  assert.notEqual(other.requestId, ctx.requestId);
  assert.equal(other.transport, 'mcp');
});

test('shared classifier hides internals and keeps known accounting codes', () => {
  const requestId = '11111111-1111-4111-8111-111111111111';
  const classified = classifyError(
    new Error('SELECT * FROM secrets WHERE path=/var/lib/taikun-books'),
    requestId,
  );
  assert.equal(classified.status, 500);
  assert.equal(classified.body.error.code, 'internal_error');
  assert.equal(classified.body.error.requestId, requestId);
  assert.doesNotMatch(classified.body.error.message, /SELECT|secrets|\/var\/lib/i);
  const known = classifyError(
    Object.assign(new Error('This record type is not exposed by the accounting service'), {
      status: 404,
      code: 'schema_unavailable',
    }),
    requestId,
  );
  assert.equal(known.status, 404);
  assert.equal(known.body.error.code, 'schema_unavailable');
  assert.equal(known.body.error.requestId, requestId);
  for (const code of ['queue_full', 'recovery_required', 'closed'] as const) {
    const unavailable = classifyError(
      Object.assign(new Error('The service is busy. Retry this request shortly.'), {
        status: 503,
        code,
      }),
      requestId,
    );
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.body.error.code, code);
    assert.match(unavailable.body.error.message, /retry|restart|stopping/i);
    assert.doesNotMatch(unavailable.body.error.message, /no success receipt/i);
  }
});

test('contract and MCP discovery are role-specific and list only admitted capabilities', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e1-contract-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    await ensureCredentials(dir);
    const adminToken = (await readFile(path.join(dir, 'owner.token'), 'utf8')).trim();
    const bookkeeperPath = await addCredential(dir, 'e1:bookkeeper', 'bookkeeper', 'agent');
    const readerPath = await addCredential(dir, 'e1:reader', 'reader', 'human');
    const bookkeeperToken = (await readFile(bookkeeperPath, 'utf8')).trim();
    const readerToken = (await readFile(readerPath, 'utf8')).trim();
    const { base, server } = await listen(engine, path.join(dir, 'auth.json'));
    const clients: Client[] = [];
    try {
      const expected = {
        admin: admittedActions,
        bookkeeper: bookkeeperActions.filter((action) =>
          !['me.changePassword', 'me.tokens.create', 'me.tokens.revoke'].includes(action)),
        reader: readerActions,
      };
      for (const [role, token] of [
        ['admin', adminToken],
        ['bookkeeper', bookkeeperToken],
        ['reader', readerToken],
      ] as const) {
        const contractResponse = await fetch(base + '/api/v1/contract', {
          headers: { Authorization: 'Bearer ' + token },
        });
        assert.equal(contractResponse.status, 200);
        assert.match(String(contractResponse.headers.get('x-request-id')), uuid);
        const contract = (await contractResponse.json()) as Contract;
        assert.deepEqual(contract.capabilities?.actions, expected[role]);
        assert.deepEqual(contract.capabilities?.schemas.read, readableSchemas);
        assert.deepEqual(contract.capabilities?.schemas.write, writableSchemas);
        assert.deepEqual(contract.capabilities?.reports, admittedReports);
        assert.ok(!contract.capabilities?.schemas.read.includes('LoyaltyProgram'));
        assert.ok(!contract.capabilities?.schemas.read.includes('POSSettings'));
        assert.ok(!contract.capabilities?.schemas.read.includes('TBReceipt'));
        assert.deepEqual(
          Object.keys(contract.paths).sort(),
          expected[role]
            .map((action) => `/api/v1/operations/${action}`)
            .sort(),
        );
        const client = new Client({ name: 'e1-' + role, version: '1.0.0' });
        clients.push(client);
        await client.connect(
          new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
            requestInit: { headers: { Authorization: 'Bearer ' + token } },
          }),
        );
        const tools = await client.listTools();
        assert.deepEqual(
          tools.tools.map((tool) => tool.name).sort(),
          expected[role].map(toolName).sort(),
        );
      }
      const forecastResponse = await fetch(base + '/api/v1/operations/forecast.scenario.create', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + bookkeeperToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'API plan',
          startMonth: '2027-01',
          months: 1,
          drivers: {
            openingCashCents: -100,
            firstMonthRevenueCents: 10000,
            monthlyRevenueGrowthBps: 0,
            costOfRevenueBps: 0,
            collectionLagMonths: 0,
            monthlyOperatingExpensesCents: 0,
            personnel: [],
          },
          idempotencyKey: 'e1-forecast-create',
        }),
      });
      assert.equal(forecastResponse.status, 200);
      const { result: { id } } = await forecastResponse.json();
      const mcpForecast = await clients[2].callTool({ name: 'books_forecast_run', arguments: { id } });
      assert.equal(mcpForecast.isError, undefined);
      const mcpContent = (mcpForecast.content as Array<{text: string}>)[0];
      assert.equal(JSON.parse(mcpContent.text).summary.closingCashCents, 9900);
      const workbook = await clients[1].callTool({
        name: 'books_forecast_workbook_create',
        arguments: { name: 'MCP plan', idempotencyKey: 'mcp-create-plan' },
      });
      const item = (workbook.content as Array<{ text: string }>)[0];
      const { result: { id: workbookId } } = JSON.parse(item.text);
      const updated = await clients[1].callTool({
        name: 'books_forecast_workbook_editCells',
        arguments: {
          id: workbookId,
          expectedVersion: 1,
          idempotencyKey: 'mcp-update-plan',
          cells: [
            { sheet: 'Plan', cell: 'A1', value: 5 },
            { sheet: 'Plan', cell: 'B1', formula: '=A1*3' },
          ],
        },
      });
      assert.equal(updated.isError, undefined);
      const cells = await clients[2].callTool({
        name: 'books_forecast_workbook_readCells',
        arguments: { id: workbookId, sheet: 'Plan', range: 'B1' },
      });
      const cellContent = (cells.content as Array<{ text: string }>)[0];
      assert.equal(JSON.parse(cellContent.text).cells[0][0].value, 15);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await closeServer(server);
    }
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('unadmitted schemas and raw query fields are refused', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e1-schema-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    for (const schema of ['LoyaltyProgram', 'POSSettings', 'SetupWizard', 'TBAudit']) {
      await assert.rejects(
        () => engine.call(reader, 'document.list', { schema }),
        (error: Error & { code?: string; status?: number }) => {
          assert.equal(error.code, 'schema_unavailable');
          assert.equal(error.status, 404);
          return true;
        },
      );
    }
    await assert.rejects(
      () =>
        engine.call(reader, 'document.list', {
          schema: 'Party',
          sql: 'SELECT * FROM Party',
        } as never),
      (error: Error & { code?: string; status?: number }) => {
        assert.equal(error.code, 'invalid_request');
        assert.equal(error.status, 400);
        return true;
      },
    );
    await assert.rejects(
      () =>
        engine.call(reader, 'company.status', {
          role: 'admin',
          requestId: 'client-id',
          transport: 'forged',
        } as never),
      (error: Error & { code?: string; status?: number }) => {
        assert.equal(error.code, 'invalid_request');
        assert.equal(error.status, 400);
        return true;
      },
    );
    const status = (await engine.call(reader, 'company.status', {})) as Record<
      string,
      Json
    >;
    const actor = status.actor as unknown as Actor;
    assert.equal(actor.id, reader.id);
    assert.equal(actor.role, 'reader');
    const reports = (await engine.call(reader, 'report.list', {})) as Array<{
      name: string;
    }>;
    assert.deepEqual(
      reports.map((report) => report.name),
      admittedReports,
    );
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('HTTP and MCP return the same public error object', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e1-errors-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    await ensureCredentials(dir);
    const token = (await readFile(path.join(dir, 'owner.token'), 'utf8')).trim();
    const { base, server } = await listen(engine, path.join(dir, 'auth.json'));
    const client = new Client({ name: 'e1-errors', version: '1.0.0' });
    try {
      const httpUnknown = await fetch(base + '/api/v1/operations/ledger.query', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          'X-Request-Id': 'client-supplied-id',
        },
        body: '{}',
      });
      const mcpMethod = await fetch(base + '/mcp', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token },
      });
      assert.equal(mcpMethod.status, 405);
      const methodError = publicError(await mcpMethod.json());
      assert.equal(methodError.code, 'method_not_allowed');
      assert.equal(mcpMethod.headers.get('x-request-id'), methodError.requestId);
      assert.equal(httpUnknown.status, 404);
      const httpError = publicError(await httpUnknown.json());
      assert.equal(httpError.code, 'action_unknown');
      assert.equal(httpUnknown.headers.get('x-request-id'), httpError.requestId);
      assert.notEqual(httpError.requestId, 'client-supplied-id');
      await client.connect(
        new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
          requestInit: { headers: { Authorization: 'Bearer ' + token } },
        }),
      );
      const mcpUnknown = await client.callTool({
        name: 'books_ledger_query',
        arguments: {},
      });
      assert.equal(mcpUnknown.isError, true);
      const mcpError = publicError(
        JSON.parse((mcpUnknown.content as Array<{ text: string }>)[0].text),
      );
      assert.equal(mcpError.code, httpError.code);
      assert.equal(mcpError.message, httpError.message);
      const httpSchema = await fetch(base + '/api/v1/operations/document.list', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ schema: 'LoyaltyProgram' }),
      });
      assert.equal(httpSchema.status, 404);
      const httpSchemaError = publicError(await httpSchema.json());
      assert.equal(httpSchemaError.code, 'schema_unavailable');
      const mcpSchema = await client.callTool({
        name: 'books_document_list',
        arguments: { schema: 'LoyaltyProgram' },
      });
      assert.equal(mcpSchema.isError, true);
      const mcpSchemaError = publicError(
        JSON.parse((mcpSchema.content as Array<{ text: string }>)[0].text),
      );
      assert.equal(mcpSchemaError.code, httpSchemaError.code);
      assert.equal(mcpSchemaError.message, httpSchemaError.message);
    } finally {
      await client.close();
      await closeServer(server);
    }
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('unexpected failures are safe on HTTP and MCP', async () => {
  const leak = 'SELECT * FROM secrets WHERE path=/var/lib/taikun-books';
  const engine: AccountingEngine = {
    async call() {
      throw new Error(leak);
    },
    async close() {},
    health() {
      return { ready: true, stopping: false };
    },
    async verifyPassword() {
      throw new Error(leak);
    },
    async registerUser() {
      throw new Error(leak);
    },
    async acceptInvitation() {
      throw new Error(leak);
    },
    async requestPasswordReset() {
      throw new Error(leak);
    },
    async resetPasswordWithToken() {
      throw new Error(leak);
    },
    async lookupToken() {
      return null;
    },
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e1-safe-'));
  try {
    await ensureCredentials(dir);
    const token = (await readFile(path.join(dir, 'owner.token'), 'utf8')).trim();
    const { base, server } = await listen(engine, path.join(dir, 'auth.json'));
    const client = new Client({ name: 'e1-safe', version: '1.0.0' });
    try {
      const http = await fetch(base + '/api/v1/operations/company.status', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(http.status, 500);
      const httpError = publicError(await http.json());
      assert.equal(httpError.code, 'internal_error');
      assert.doesNotMatch(httpError.message, /SELECT|secrets|\/var\/lib/i);
      assert.equal(http.headers.get('x-request-id'), httpError.requestId);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
          requestInit: { headers: { Authorization: 'Bearer ' + token } },
        }),
      );
      const mcp = await client.callTool({
        name: 'books_company_status',
        arguments: {},
      });
      assert.equal(mcp.isError, true);
      const mcpError = publicError(
        JSON.parse((mcp.content as Array<{ text: string }>)[0].text),
      );
      assert.equal(mcpError.code, 'internal_error');
      assert.equal(mcpError.message, httpError.message);
      assert.doesNotMatch(mcpError.message, /SELECT|secrets|\/var\/lib/i);
    } finally {
      await client.close();
      await closeServer(server);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
