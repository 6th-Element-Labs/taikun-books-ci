import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  AccountingEngine,
  AppError,
  ExecutionContext,
  actions,
  classifyError,
  newRequestId,
  payloads,
  writeActions,
} from './contracts';
import { visibleActions } from './capabilities';
import type { Request, Response } from 'express';
const description: Partial<Record<(typeof actions)[number], string>> = {
  'document.create':
    'Create a draft accounting record. Does not send messages or move money.',
  'document.submit':
    'Post a draft through Frappe Books validation and ledger posting. Does not execute a bank payment.',
  'document.cancel':
    'Cancel a posted record using the Books reversal lifecycle. Requires administrator authority and a reason of 3 to 500 characters.',
  'migration.opening.preview': 'Validate a mapped USD opening trial balance and return its preview digest.',
  'migration.opening.post': 'Post a reviewed opening trial balance as one journal in a new book.',
  'period.close':
    'Close the books through a date after draft resolution and bank approval or a documented administrator exception.',
  'period.year_end':
    'Post income and expense into Retained Earnings and lock the fiscal year. Requires administrator authority. Does not file a tax return.',
  'model.usage': 'Read company model calls, tokens, and estimated cost by workflow. Requires administrator authority.',
  'report.run': 'Run an inherited Books report against committed accounting records.',
  'forecast.scenario.list': 'List saved monthly operating plans and what-if scenarios.',
  'forecast.scenario.get': 'Read a scenario, its drivers, and its edit version.',
  'forecast.scenario.create': 'Create a draft operating plan in USD with a fixed monthly horizon.',
  'forecast.scenario.copy': 'Copy a specific version of a saved plan into an editable what-if scenario.',
  'forecast.scenario.update': 'Replace a draft scenario’s drivers using its current edit version.',
  'forecast.scenario.freeze': 'As an administrator, freeze a plan and its calculated forecast for future comparison.',
  'forecast.run': 'Calculate a saved scenario or return its frozen forecast. Amounts are in USD cents.',
  'forecast.compare': 'Compare two saved scenarios covering the same months. Deltas are scenario minus baseline.',
  'forecast.workbook.list': 'List saved Planning spreadsheets and what-if copies.',
  'forecast.workbook.get': 'Read a Planning workbook snapshot and its edit version. Pass knownVersion to omit unchanged spreadsheet contents.',
  'forecast.workbook.readCells': 'Read calculated values and source formulas in an A1 range. Use the worksheet name or ID.',
  'forecast.workbook.create': 'Create a blank editable Planning workbook.',
  'forecast.workbook.import': 'Upload an Excel .xlsx file by filename and Base64 contents and import it as an editable Planning workbook.',
  'forecast.workbook.save': 'Replace the editable workbook snapshot using the version returned by forecast.workbook.get. Pass the Univer workbook snapshot as a JSON string.',
  'forecast.workbook.editCells': 'Edit values or formulas in one atomic batch, using worksheet names and A1 cell addresses. Use a null value to clear a cell. Books recalculates the saved workbook.',
  'forecast.workbook.copy': 'Copy a saved workbook and its formulas into a new what-if scenario.',
  'forecast.workbook.compare': 'Compare saved workbook cells and their recalculated values. Numeric deltas are scenario minus baseline.',
  'bank.import':
    'Import a CSV or OFX/QFX statement into For Review. Does not post the ledger or send a bank payment.',
  'bank.list': 'List imported bank lines. Read only.',
  'bank.suggest': 'Suggest unmatched Payments or Journals for one For Review line. Read only.',
  'bank.bill.list': 'Find posted USD bills eligible for this withdrawal. Read only.',
  'bank.bill.apply': 'Record and match an imported withdrawal as a payment against an approved bill.',
  'bank.match': 'Link a For Review line to an existing submitted Payment or Journal. Does not post.',
  'bank.add':
    'Create and submit a Payment or Journal for a For Review line, or record an owner-paid company cost. Does not send a bank payment.',
  'bank.exclude': 'Keep a For Review line out of the books. Requires a reason.',
  'bank.include': 'Return an excluded line to For Review. Requires administrator authority.',
  'bank.reconcile':
    'Approve a USD bank statement through its cutoff after the statement and adjusted ledger agree.',
  'bank.reconciliations': 'Read approved statements, opening and ending balances, and outstanding entries.',
  'mail.poll':
    'Fetch unseen mail addressed to books@. Stores evidence. Does not post the ledger or send mail.',
  'mail.intake.metrics': 'Read intake processing, review, and duplicate metrics.',
  'mail.intake.list': 'List queued, active, and failed forwarded documents. Read only.',
  'mail.intake.retry': 'Retry a failed forwarded document without creating a new ledger entry.',
  'mail.intake.original': 'Download the retained original email for an intake record. Read only.',
  'mail.list': 'List stored inbound messages. Read only.',
  'evidence.ingest':
    'Store a file as evidence. Does not post the ledger.',
  'evidence.list': 'List stored evidence. Read only.',
  'evidence.get': 'Read one evidence record and its file bytes. Read only.',
  'evidence.attach': 'Link evidence to an invoice, bill, payment, journal, or bank line.',
  'evidence.detach': 'Remove an evidence link. The file stays in the store.',
  'expense.draft.list': 'List forwarded receipt and bill drafts. A submitter sees only their own. Read only.',
  'expense.draft.linkBill': 'Attach a matching vendor document to an existing bill without posting a ledger entry.',
  'expense.draft.get': 'Read a forwarded document draft and its source text. Read only.',
  'expense.draft.sync':
    'Create drafts for stored mail that has none yet. Does not post the ledger.',
  'expense.draft.update': 'Correct a receipt or bill draft. Does not post the ledger.',
  'expense.draft.withdraw': 'Withdraw a receipt draft. Does not post the ledger.',
  'expense.draft.preview': 'Read the proposed receipt journal or vendor bill and possible duplicates.',
  'expense.funding.get': 'Read eligible accounts and company receipt funding settings.',
  'expense.funding.configure': 'Set the company funding accounts for cash, cards, owner advances, and employee reimbursements.',
  'expense.draft.accept': 'Approve a reviewed USD receipt. Posting a forwarded bill requires a human reviewer and the current draft version.',
  'expense.draft.reject': 'Reject a receipt draft with a reason. Does not post the ledger.',
  'expense.bill.rules': 'List routine vendor bill approval rules. Read only.',
  'expense.bill.rule.save': 'Set the expense account and maximum for routine approval of an established supplier.',
  'expense.bill.batch.list': 'Preview routine bills eligible for batch approval without exceptions. Read only.',
  'expense.bill.batch.approve': 'Post reviewed routine bills as one batch. Requires human approval.',
  'expense.draft.extract':
    'Read every attachment on open receipt drafts and fill the fields. Any file type is sent to the model when it has no text. Does not post the ledger.',
  'user.list': 'List named users. Requires administrator authority. Read only.',
  'user.create':
    'Create a named user with a password and one or more groups. Requires administrator authority.',
  'user.invite': 'Invite a user. Returns a one-time accept URL. Does not send mail.',
  'user.disable': 'Disable a user. The last admin cannot be disabled.',
  'user.createToken':
    'Mint an agent token for a user. The secret is shown once. Requires administrator authority.',
  'me.get': 'Read the signed-in user. Read only.',
  'me.changePassword': 'Change the signed-in user password.',
  'me.tokens.create':
    'Mint a personal agent token at or below the user role. The secret is shown once.',
  'me.tokens.revoke': 'Revoke one of the signed-in user agent tokens.',
};
function toolName(action: (typeof actions)[number]) {
  return 'books_' + action.replaceAll('.', '_');
}
function publicToolError(error: unknown, requestId: string) {
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(classifyError(error, requestId).body),
      },
    ],
  };
}
export { visibleActions };
export async function handleMcp(
  req: Request,
  res: Response,
  engine: AccountingEngine,
  context: ExecutionContext,
) {
  const server = new Server(
    { name: 'taikun-books', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );
  const visible = visibleActions(context.actor);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: visible.map((action) => ({
      name: toolName(action),
      description: description[action] || action.replaceAll('.', ' '),
      inputSchema: z.toJSONSchema(payloads[action], { target: 'draft-7', io: 'input' }) as {
        type: 'object';
        properties?: Record<string, unknown>;
      },
      annotations: {
        readOnlyHint: !writeActions.has(action),
        destructiveHint:
          action === 'document.cancel' ||
          action === 'period.close' ||
          action === 'period.year_end',
        idempotentHint: true,
        openWorldHint: false,
      },
    })),
  }));
  const requestId =
    (req as Request & { requestId?: string }).requestId ||
    res.getHeader('X-Request-Id')?.toString() ||
    newRequestId();
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const action = visible.find((a) => toolName(a) === request.params.name);
    if (!action) {
      const known = actions.find((a) => toolName(a) === request.params.name);
      return publicToolError(
        known
          ? new AppError(403, 'forbidden', 'Your role does not permit this operation')
          : new AppError(404, 'action_unknown', 'Unknown operation'),
        requestId,
      );
    }
    try {
      const result = await engine.call(
        { ...context, requestId },
        action,
        request.params.arguments || {},
      );
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return publicToolError(error, requestId);
    }
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
