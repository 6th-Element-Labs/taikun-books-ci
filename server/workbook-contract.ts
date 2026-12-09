import { z } from 'zod';

export const maxWorkbookRows = 2000;
export const maxWorkbookColumns = 200;
export const maxWorkbookSheets = 24;
export const maxWorkbookCells = 30000;
export const maxWorkbookBytes = 4_000_000;
export const maxUploadBytes = 4_500_000;
export const maxFormulaLength = 4096;

const id = z.string().uuid();
const name = z.string().trim().min(1).max(160);
const version = z.number().int().positive().safe();
const sheet = z.string().min(1).max(100);
const address = z
  .string()
  .regex(/^[A-Z]{1,3}[1-9][0-9]{0,3}$/i, 'Use a cell address such as B2');
const range = z
  .string()
  .regex(
    /^[A-Z]{1,3}[1-9][0-9]{0,3}(:[A-Z]{1,3}[1-9][0-9]{0,3})?$/i,
    'Use a range such as A1:C5',
  );
const key = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/);
const edit = { id, expectedVersion: version, idempotencyKey: key };
const cellUpdate = z.union([
  z
    .object({
      sheet,
      cell: address,
      value: z.union([
        z.string().max(32767),
        z.number().finite(),
        z.boolean(),
        z.null(),
      ]),
    })
    .strict(),
  z
    .object({
      sheet,
      cell: address,
      formula: z.string().min(2).max(maxFormulaLength).startsWith('='),
    })
    .strict(),
]);

export const planningMonth = z.string().regex(/^(19|20)\d{2}-(0[1-9]|1[0-2])$/);
const lineId = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);
const planLine = z
  .object({
    key: lineId,
    label: name,
    sheet,
    firstCell: address,
    openingCell: address.optional(),
    section: z.enum(['income', 'balance', 'cashflow']),
    basis: z.enum(['movement', 'closing']),
    normal: z.enum(['debit', 'credit']),
    accounts: z.array(z.string().min(1).max(140)).max(200),
    metric: z.enum(['revenue', 'directCosts', 'cash']).optional(),
  })
  .strict();
export const planMapping = z
  .object({
    startMonth: planningMonth,
    months: z.number().int().min(1).max(60),
    lines: z.array(planLine).min(1).max(48),
  })
  .strict();
export type PlanningMapping = z.output<typeof planMapping>;
export type PlanningLine = z.output<typeof planLine>;
const configVersion = z.number().int().nonnegative().safe();
const publication = z.enum(['budget', 'forecast']);
const pageSize = z.number().int().min(1).max(200).default(50);
const pageOffset = z.number().int().min(0).max(100000).default(0);

// This registry also supplies the HTTP and MCP validation schemas.
export const workbookPayloads = {
  'forecast.workbook.list': z
    .object({
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).max(100000).default(0),
    })
    .strict(),
  'forecast.workbook.get': z.object({ id, knownVersion: version.optional() }).strict(),
  'forecast.workbook.readCells': z.object({ id, sheet, range }).strict(),
  'forecast.workbook.create': z.object({ name, idempotencyKey: key }).strict(),
  'forecast.workbook.import': z
    .object({
      filename: name,
      contentBase64: z
        .string()
        .min(1)
        .max(Math.ceil(maxUploadBytes / 3) * 4),
      idempotencyKey: key,
    })
    .strict(),
  'forecast.workbook.save': z
    .object({
      ...edit,
      snapshotJson: z.string().min(2).max(maxWorkbookBytes),
    })
    .strict(),
  'forecast.workbook.editCells': z
    .object({
      ...edit,
      cells: z.array(cellUpdate).min(1).max(500),
    })
    .strict(),
  'forecast.workbook.copy': z.object({ ...edit, name }).strict(),
  'forecast.workbook.planning': z.object({ id }).strict(),
  'forecast.workbook.mapActuals': z
    .object({
      ...edit,
      expectedConfigVersion: configVersion,
      mapping: planMapping,
    })
    .strict(),
  'forecast.workbook.variance': z.object({ id, month: planningMonth }).strict(),
  'forecast.workbook.transactions': z
    .object({
      id,
      month: planningMonth,
      line: lineId,
      limit: pageSize,
      offset: pageOffset,
      configVersion,
    })
    .strict(),
  'forecast.workbook.explain': z
    .object({
      ...edit,
      month: planningMonth,
      line: lineId,
      expectedConfigVersion: configVersion,
      explanation: z.string().trim().min(1).max(2000),
      expectedExplanationVersion: configVersion.default(0),
    })
    .strict(),
  'forecast.workbook.rollForward': z
    .object({
      ...edit,
      expectedConfigVersion: configVersion,
      through: planningMonth,
      name,
    })
    .strict(),
  'forecast.workbook.history': z
    .object({ id, limit: pageSize, offset: pageOffset })
    .strict(),
  'forecast.workbook.review': z
    .object({
      id,
      version: version.optional(),
      baseVersion: version.optional(),
      limit: pageSize,
      offset: pageOffset,
    })
    .strict(),
  'forecast.workbook.restore': z.object({ ...edit, version }).strict(),
  'forecast.workbook.approve': z
    .object({
      ...edit,
      expectedConfigVersion: configVersion,
      kind: publication,
    })
    .strict(),
  'forecast.workbook.addDrivers': z
    .object({
      ...edit,
      startMonth: planningMonth,
      months: z.number().int().min(1).max(60),
    })
    .strict(),
  'forecast.workbook.report': z
    .object({
      id,
      timeZone: z.string().min(1).max(80).optional(),
      interval: z.enum(['month', 'quarter', 'year']).default('month'),
    })
    .strict(),
  'forecast.workbook.export': z
    .object({
      id,
      format: z.enum(['xlsx', 'pdf']),
      timeZone: z.string().min(1).max(80).optional(),
    })
    .strict(),
  'forecast.workbook.compare': z
    .object({
      baseId: id,
      scenarioId: id,
      limit: z.number().int().min(1).max(500).default(100),
      offset: z.number().int().min(0).max(100000).default(0),
    })
    .strict(),
} as const;

export type WorkbookAction = keyof typeof workbookPayloads;
export type WorkbookInput<A extends WorkbookAction> = z.output<
  (typeof workbookPayloads)[A]
>;
export const workbookActions = Object.keys(workbookPayloads) as WorkbookAction[];

export function isWorkbookAction(action: string): action is WorkbookAction {
  return Object.hasOwn(workbookPayloads, action);
}
