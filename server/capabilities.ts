import { z } from 'zod';
import { operationResultSchema } from './operation-results';
import {
  Action,
  Actor,
  Group,
  Role,
  actions,
  adminActions,
  admittedReports,
  evidenceRelayId,
  normalizeGroups,
  payloads,
  readableSchemas,
  writableSchemas,
  writeActions,
} from './contracts';

export function actionsForGroups(memberOf: readonly Group[]): Action[] {
  if (memberOf.includes('admin')) return [...actions];
  const allowed = new Set<Action>(['company.status']);
  for (const action of actions) {
    if (action.startsWith('me.')) allowed.add(action);
  }
  if (memberOf.includes('write')) {
    for (const action of actions) {
      if (!adminActions.has(action)) allowed.add(action);
    }
  }
  if (memberOf.includes('read')) {
    for (const action of actions) {
      if (!writeActions.has(action) && !adminActions.has(action) && action !== 'mail.intake.original') allowed.add(action);
    }
  }
  if (memberOf.includes('receipts')) {
    for (const action of [
      'expense.draft.list',
      'expense.draft.get',
      'expense.draft.update',
      'expense.draft.withdraw',
    ] as const)
      allowed.add(action);
  }
  return actions.filter((action) => allowed.has(action));
}

export function actionsFor(role: Role): Action[] {
  return actionsForGroups(normalizeGroups(undefined, role));
}

const personalCredentialActions = new Set<Action>([
  'me.changePassword',
  'me.tokens.create',
  'me.tokens.revoke',
]);

export function visibleActions(actor: Actor) {
  if (actor.kind === 'agent' && actor.id === evidenceRelayId) return ['evidence.ingest'] as Action[];
  const allowed = actionsForGroups(normalizeGroups(actor.groups, actor.role));
  return actor.kind === 'human'
    ? allowed
    : allowed.filter((action) => !personalCredentialActions.has(action));
}

export function isReadableSchema(name: string) {
  return (readableSchemas as readonly string[]).includes(name);
}

export function isWritableSchema(name: string) {
  return (writableSchemas as readonly string[]).includes(name);
}

export function buildPublicContract(actor: Actor) {
  const available = visibleActions(actor);
  const memberOf = normalizeGroups(actor.groups, actor.role);
  const books =
    memberOf.includes('admin') || memberOf.includes('write') || memberOf.includes('read');
  return {
    openapi: '3.1.0',
    info: { title: 'Taikun Books accounting API', version: '1.1.0' },
    components: {
      securitySchemes: {
        AccessKey: { type: 'http', scheme: 'bearer' },
        BrowserSession: { type: 'apiKey', in: 'cookie', name: 'books_session' },
        CSRF: { type: 'apiKey', in: 'header', name: 'X-CSRF-Token' },
      },
      responses: {
        Error: {
          description: 'The operation did not commit',
          content: { 'application/json': { schema: {
            type: 'object', required: ['error'],
            properties: { error: {
              type: 'object', required: ['code', 'message', 'requestId'],
              properties: { code: { type: 'string' }, message: { type: 'string' }, requestId: { type: 'string' } },
            } },
          } } },
        },
      },
    },
    capabilities: {
      actions: available,
      schemas: {
        read: books ? [...readableSchemas] : [],
        write: books ? [...writableSchemas] : [],
      },
      reports: books ? [...admittedReports] : [],
    },
    paths: Object.fromEntries(
      available.map((action) => [
        `/api/v1/operations/${action}`,
        {
          post: {
            operationId: action,
            security: [{ AccessKey: [] }, writeActions.has(action)
              ? { BrowserSession: [], CSRF: [] } : { BrowserSession: [] }],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: z.toJSONSchema(payloads[action], { target: 'draft-7', io: 'input' }),
                },
              },
            },
            responses: {
              '200': {
                description: 'Accounting operation result',
                content: { 'application/json': {
                  schema: z.toJSONSchema(operationResultSchema(action), { target: 'draft-2020-12', io: 'output' }),
                } },
              },
              ...Object.fromEntries(['400', '401', '403', '404', '409', '413', '429', '500', '503']
                .map((status) => [status, { $ref: '#/components/responses/Error' }])),
            },
          },
        },
      ]),
    ),
  };
}
