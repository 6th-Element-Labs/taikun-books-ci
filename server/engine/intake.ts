import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Knex } from 'knex';
import { Actor, AppError } from '../contracts';
import { mailEvidence, prepareMailAttachments, upsertEvidence } from './evidence';
import { applyExpenseExtraction } from './expenses';
import { extractReceipt, type ExtractLog, type ReceiptFields } from './extract-receipt';
import { readAttachment } from './read-attachment';

type Job = {
  messageId: string;
  raw: Buffer | null;
  actor: string;
  state: string;
  attempts: number;
  available: string;
  updated: string;
  expectedUpdated: string | null;
};
type Mail = { messageId: string; fromAddr: string; extractedText: string };
const maxAttempts = 3;

export async function enqueueUnprocessed(db: Knex, actor: Actor) {
  const now = new Date().toISOString();
  // Existing drafts remain authoritative. Legacy evidence-only messages can still enter intake.
  const pending = db('TBMailMessage as mail')
    .whereNotExists(db('TBExpenseDraft as draft').whereColumn('draft.messageId', 'mail.messageId'))
    .whereNotExists(db('TBMailIntake as job').whereColumn('job.messageId', 'mail.messageId'))
    .select('mail.messageId', db.raw('? as actor, ? as state, ? as available, ? as updated',
      [actor.id, 'queued', now, now]));
  const inserted = await db('TBMailIntake').insert(pending).returning('messageId');
  return { queued: inserted.length };
}

export async function requeueIntake(db: Knex, actor: Actor, messageId: string, failedOnly = false) {
  const job = await db('TBMailIntake').where({ messageId })
    .select('state', 'error', db.raw('raw IS NOT NULL as originalAvailable')).first();
  const draft = await db('TBExpenseDraft').where({ messageId }).select('updated', 'status').first();
  if (job?.state === 'failed' && !job.originalAvailable && job.error?.includes('exceeds 12 MB'))
    throw new AppError(409, 'invalid_state', 'Forward a smaller copy from the mailbox');
  if (job?.state === 'processing' || (failedOnly && !['retry', 'failed'].includes(job?.state)))
    throw new AppError(409, 'invalid_state', 'This document is not available for retry');
  if (draft && ['posted', 'withdrawn', 'rejected'].includes(draft.status))
    throw new AppError(409, 'immutable_record', 'This draft is closed');
  if (!await db('TBMailMessage').where({ messageId }).select('messageId').first())
    throw new AppError(404, 'not_found', 'No source email exists with this identifier');
  const now = new Date().toISOString();
  await db('TBMailIntake').insert({
    messageId, actor: actor.id, state: 'queued', attempts: 0, available: now, updated: now,
    error: null, expectedUpdated: draft?.updated || null,
  }).onConflict('messageId').merge(['actor', 'state', 'attempts', 'available', 'updated', 'error', 'expectedUpdated']);
  return { queued: 1 };
}

export async function intakeStatus(db: Knex, limit: number, offset: number) {
  const active = db('TBMailIntake as job').whereNot('job.state', 'ready');
  const count = await active.clone().count({ count: '*' }).first();
  return {
    total: Number(count?.count || 0), limit, offset,
    records: await active.clone().join('TBMailMessage as mail', 'mail.messageId', 'job.messageId')
      .select('job.messageId', 'job.state', 'job.attempts', 'job.error', 'job.updated', 'job.available',
        'mail.subject', 'mail.received', db.raw('job.raw IS NOT NULL as originalAvailable'))
      .orderBy('job.updated', 'desc').orderBy('job.messageId').limit(limit).offset(offset),
  };
}

export async function intakeMetrics(db: Knex) {
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const [jobs, oldest, approvals, corrections, duplicates] = await Promise.all([
    db('TBMailIntake').select('state').count({ count: '*' }).groupBy('state'),
    db('TBMailIntake as job').join('TBMailMessage as mail', 'mail.messageId', 'job.messageId')
      .whereNot('job.state', 'ready').min({ received: 'mail.received' }).first(),
    db('TBExpenseDraft').where({ status: 'posted' }).where('updated', '>=', since)
      .count({ count: '*' })
      .select(db.raw('avg((julianday(updated) - julianday(created)) * 1440) as minutes')).first(),
    db('TBAudit').where({ action: 'expense.draft.update' }).where({ actorKind: 'human' }).where('created', '>=', since)
      .select(db.raw("count(distinct json_extract(request, '$.id')) as count")).first(),
    db('TBExpenseDraft').where({ status: 'duplicate' }).count({ count: '*' }).first(),
  ]);
  return {
    windowDays: 30,
    jobs: Object.fromEntries(jobs.map(({ state, count }) => [state, Number(count)])),
    oldestPending: oldest?.received || null,
    approved: Number(approvals?.count || 0),
    corrected: Number(corrections?.count || 0),
    possibleDuplicates: Number(duplicates?.count || 0),
    averageReviewMinutes: approvals?.minutes == null ? null : Math.max(0, Math.round(approvals.minutes)),
  };
}

export async function originalMail(db: Knex, messageId: string) {
  const job = await db('TBMailIntake').where({ messageId }).select('raw').first() as { raw?: Buffer } | undefined;
  if (!job?.raw) throw new AppError(404, 'not_found', 'Original email is unavailable for this document');
  return { filename: 'forwarded-document.eml', contentBase64: job.raw.toString('base64') };
}

export function createIntakeWorker(
  db: Knex,
  run: <T>(work: () => Promise<T>) => Promise<T>,
  actor: Actor,
  evidenceDir: string,
  extract = extractReceipt,
) {
  let active: Promise<void> | undefined;
  let stopping = false;
  async function claim() {
    return run(() => db.transaction(async (trx) => {
      const now = new Date().toISOString();
      const job = await trx('TBMailIntake').whereIn('state', ['queued', 'retry'])
        .where('available', '<=', now).orderBy('available').orderBy('messageId').first() as Job | undefined;
      if (!job) return;
      job.attempts += 1;
      await trx('TBMailIntake').where({ messageId: job.messageId }).update({
        state: 'processing', attempts: job.attempts, updated: now, error: null,
      });
      const mail = await trx('TBMailMessage').where({ messageId: job.messageId })
        .select('messageId', 'fromAddr', 'extractedText').first() as Mail;
      const links = job.raw ? [] : await mailEvidence(trx, job.messageId).select('sha256', 'mimeType', 'filename');
      return { job, mail, links };
    }));
  }
  async function workOne() {
    const claimed = await claim();
    if (!claimed) return false;
    const { job, mail, links } = claimed;
    const events: Array<Parameters<ExtractLog>[0]> = [];
    try {
      // PDF, file and model work run here, outside the ledger queue and its transaction.
      const prepared = job.raw ? await prepareMailAttachments(job.raw, evidenceDir) : null;
      const files = prepared ? prepared.files.map(({ read }) => read) : await Promise.all(
        links.map(async ({ sha256, mimeType, filename }) =>
          readAttachment(await readFile(path.join(evidenceDir, sha256)), mimeType, filename)),
      );
      const fields: ReceiptFields = await extract(
        { text: prepared?.text ?? mail.extractedText, files }, (event) => events.push(event), true,
      );
      await run(() => db.transaction(async (trx) => {
        if (prepared) {
          const text = [prepared.text, ...prepared.files.map((file) => file.text)].join('\n\n').slice(0, 60000);
          await trx('TBMailMessage').where({ messageId: mail.messageId }).update({ extractedText: text });
          for (const { sha256, filename, mimeType, bytes, text } of prepared.files) {
            await upsertEvidence(trx, { ...actor, id: job.actor }, {
              sha256, filename, mimeType, bytes, extractedText: text, messageId: mail.messageId,
            });
          }
        }
        await applyExpenseExtraction(trx, mail, fields, job.expectedUpdated);
        if (events.length) await trx('TBLlmCall').insert(events.map((event) => ({ ...event, messageId: job.messageId })));
        await trx('TBMailIntake').where({ messageId: job.messageId }).update({
          state: 'ready', updated: new Date().toISOString(), error: null,
        });
      }));
    } catch (error) {
      await run(() => db.transaction(async (trx) => {
        if (events.length) await trx('TBLlmCall').insert(events.map((event) => ({ ...event, messageId: job.messageId })));
        const delay = 30000 * 2 ** (job.attempts - 1);
        await trx('TBMailIntake').where({ messageId: job.messageId }).update({
          state: job.attempts < maxAttempts ? 'retry' : 'failed',
          available: new Date(Date.now() + delay).toISOString(), updated: new Date().toISOString(),
          error: error instanceof AppError && error.code === 'invalid_request'
            ? 'An attachment exceeds the evidence size limit. The original email is available.'
            : 'Extraction could not finish. Open the original email or retry.',
        });
      }));
    }
    return true;
  }
  return {
    kick() {
      if (stopping) return Promise.resolve();
      active ??= (async () => {
        // Process one bounded batch. Each iteration yields ownership of the ledger.
        for (let count = 0; count < 12 && !stopping; count += 2) {
          const worked = await Promise.all([workOne(), workOne()]);
          if (!worked.some(Boolean)) break;
        }
      })().finally(() => { active = undefined; });
      return active;
    },
    async close() {
      stopping = true;
      await active;
    },
  };
}
