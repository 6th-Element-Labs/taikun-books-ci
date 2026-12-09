import type { IWorkbookData } from '@univerjs/core';
import type { Knex } from 'knex';
import { AppError, type Actor } from '../contracts';

export const workbookTable = 'TBPlanningWorkbook';
export const revisionTable = 'TBPlanningRevision';

export type WorkbookRow = {
  id: string;
  name: string;
  version: number;
  snapshot: string;
  sourceFilename: string | null;
  baseId: string | null;
  baseVersion: number | null;
  updatedAt: string;
};

export function readSnapshot(row: { snapshot: string }): IWorkbookData {
  return JSON.parse(row.snapshot) as IWorkbookData;
}

export async function getWorkbook(db: Knex, id: string) {
  const row = await db<WorkbookRow>(workbookTable).where({ id }).first();
  if (!row)
    throw new AppError(404, 'workbook_not_found', 'Planning workbook not found.');
  return row;
}

export async function workbookRoot(db: Knex, row: WorkbookRow) {
  if (!row.baseId) return row.id;
  const chain = (await db
    .withRecursive('family', ['id', 'baseId'], (cte) => {
      cte
        .select('id', 'baseId')
        .from(workbookTable)
        .where('id', row.id)
        .union((clause) =>
          clause
            .select('w.id', 'w.baseId')
            .from(workbookTable + ' as w')
            .join('family as f', 'f.baseId', 'w.id'),
        );
    })
    .from('family')
    .select('id')
    .whereNull('baseId')
    .first()) as { id: string } | undefined;
  if (!chain)
    throw new AppError(
      409,
      'workbook_lineage_missing',
      'The original workbook is unavailable.',
    );
  return chain.id;
}

export async function recordRevision(
  db: Knex,
  row: WorkbookRow,
  reason: string,
  actor?: Actor,
) {
  await db(revisionTable)
    .insert({
      id: row.id,
      version: row.version,
      name: row.name,
      snapshot: row.snapshot,
      actor: actor?.id ?? null,
      actorKind: actor?.kind ?? null,
      reason,
      created: row.updatedAt,
    })
    .onConflict(['id', 'version'])
    .ignore();
}

export async function getRevision(db: Knex, workbook: WorkbookRow, version: number) {
  if (version === workbook.version) return workbook;
  const old = await db(revisionTable)
    .select('snapshot', 'name')
    .where({ id: workbook.id, version })
    .first();
  if (!old)
    throw new AppError(
      404,
      'workbook_revision_not_found',
      'This workbook version predates saved history or is unavailable.',
    );
  return { ...workbook, ...old, version } as WorkbookRow;
}

export async function workbookHistory(
  db: Knex,
  row: WorkbookRow,
  limit: number,
  offset: number,
) {
  const rows = await db(revisionTable)
    .select('version', 'name', 'actor', 'actorKind', 'reason', 'created')
    .where({ id: row.id })
    .orderBy('version', 'desc')
    .limit(limit + 1)
    .offset(offset);
  if (!rows.length && offset === 0) {
    rows.push({
      name: row.name,
      version: row.version,
      actor: null,
      actorKind: null,
      reason: 'Existing version',
      created: row.updatedAt,
    });
  }
  return {
    versions: rows.slice(0, limit),
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}
