import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Knex } from 'knex';
import { Actor, AppError } from '../contracts';
import { readAttachment } from './read-attachment';
import { addressedToBooks, fromOwnMailbox, parseRfc822, reusedMessageId } from './rfc822';
import type { MailboxMessage, MailboxPort, MailCursor } from './mailbox';

export const EVIDENCE_SCHEMAS = [
  'SalesInvoice',
  'PurchaseInvoice',
  'Payment',
  'JournalEntry',
  'BankLine',
] as const;

export type EvidenceSchema = (typeof EVIDENCE_SCHEMAS)[number];

const MAX_BYTES = 4_000_000;

function invalid(code: string, message: string) {
  return new AppError(400, code, message);
}

export function isEvidenceSchema(value: string): value is EvidenceSchema {
  return (EVIDENCE_SCHEMAS as readonly string[]).includes(value);
}

async function requireTarget(db: Knex, schema: EvidenceSchema, recordName: string) {
  if (schema === 'BankLine') {
    const row = await db('TBBankLine').where({ name: recordName }).first();
    if (!row) throw new AppError(404, 'not_found', 'Bank line does not exist');
    return;
  }
  const row = await db(schema).where({ name: recordName }).first();
  if (!row) throw new AppError(404, 'not_found', 'Record not found');
}

async function writeBytes(evidenceDir: string, bytes: Buffer) {
  if (bytes.length > MAX_BYTES)
    throw invalid('invalid_request', 'File is larger than 4 MB');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await mkdir(evidenceDir, { recursive: true, mode: 0o700 });
  const dest = path.join(evidenceDir, sha256);
  try {
    const existing = await readFile(dest);
    if (createHash('sha256').update(existing).digest('hex') !== sha256)
      throw new AppError(409, 'evidence_corrupt', 'An existing attachment failed integrity verification');
    return sha256;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const staging = path.join(evidenceDir, '.' + randomUUID());
  const file = await open(staging, 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
    await file.close();
    await link(staging, dest).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
    const dir = await open(evidenceDir, 'r');
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } finally {
    await file.close();
    await unlink(staging).catch(() => {});
  }
  return sha256;
}

export async function upsertEvidence(
  db: Knex,
  actor: Actor,
  row: {
    sha256: string;
    filename: string;
    mimeType: string;
    bytes: number;
    extractedText: string;
    messageId?: string | null;
  },
) {
  const existing = await db('TBEvidence').where({ sha256: row.sha256 }).select('id').first();
  const id = existing?.id || randomUUID();
  if (!existing) {
    await db('TBEvidence').insert({
      id,
      sha256: row.sha256,
      filename: row.filename,
      mimeType: row.mimeType,
      bytes: row.bytes,
      extractedText: row.extractedText,
      messageId: row.messageId || null,
      actor: actor.id,
      created: new Date().toISOString(),
    });
  }
  if (row.messageId) {
    await db('TBMailEvidence').insert({ messageId: row.messageId, evidenceId: id })
      .onConflict(['messageId', 'evidenceId']).ignore();
  }
  return id;
}

export function mailEvidence(db: Knex, messageId: string) {
  const linked = db('TBMailEvidence').where({ messageId }).select('evidenceId');
  return db('TBEvidence').where((query) => query.where({ messageId }).orWhereIn('id', linked));
}

export async function fetchMail(mailbox: MailboxPort, cursor?: MailCursor) {
  const address = mailbox.mailAddress || 'books@taikunai.com';
  const fetched = mailbox.fetchSince ? await mailbox.fetchSince(cursor) : null;
  const messages = fetched?.messages ?? await mailbox.fetchUnseen();
  const watermark = fetched && messages.length ? { epoch: fetched.epoch, uid: messages.at(-1)!.id } : null;
  const accepted: Array<{ source: MailboxMessage; mail: ReturnType<typeof parseRfc822> }> = [];
  const acknowledgements: MailboxMessage[] = [];
  for (const source of messages) {
    const mail = parseRfc822(source.raw, true);
    if (fromOwnMailbox(mail, [mailbox.imapUser || '', address])) {
      acknowledgements.push(source);
    } else if (addressedToBooks(mail, address)) {
      if (!(await mailbox.sharedInbox?.stage(source, mail))) accepted.push({ source, mail });
      if (!source.oversized) acknowledgements.push(source);
    } else {
      await mailbox.restoreUnseen?.(source.id);
    }
  }
  return { polled: messages.length, accepted, acknowledgements, watermark, source: mailbox.sourceKey };
}

export async function saveMail(
  db: Knex,
  actor: Actor,
  batch: Awaited<ReturnType<typeof fetchMail>>,
) {
  const now = new Date().toISOString();
  let stored = 0;
  for (const { source, mail } of batch.accepted) {
    const metadata = {
      subject: mail.subject,
      fromAddr: mail.from,
      toAddr: mail.to,
      received: now,
      extractedText: mail.text.slice(0, 60000),
      actor: actor.id,
      created: now,
    };
    let messageId = mail.messageId;
    let inserted = await db('TBMailMessage').insert({ ...metadata, messageId })
      .onConflict('messageId').ignore().returning('messageId');
    if (!inserted.length) {
      const repeat = await db('TBMailIntake').where({ messageId, raw: source.raw }).select('messageId').first();
      if (repeat) continue;
      // A reused header does not establish identity. Preserve the distinct source under a stable key.
      messageId = reusedMessageId(source.raw);
      inserted = await db('TBMailMessage').insert({ ...metadata, messageId })
        .onConflict('messageId').ignore().returning('messageId');
    }
    if (!inserted.length) continue;
    await db('TBMailIntake').insert({
      messageId, raw: source.oversized ? null : source.raw, actor: actor.id,
      state: source.oversized ? 'failed' : 'queued', available: now, updated: now,
      error: source.oversized ? 'The email exceeds 12 MB. Retrieve it from the mailbox and forward a smaller copy.' : null,
    });
    stored += 1;
  }
  if (batch.source && batch.watermark) {
    await db('TBMailCursor').insert({ source: batch.source, ...batch.watermark }).onConflict('source').merge();
    const acknowledgements = batch.acknowledgements.map(({ id, epoch }) =>
      ({ source: batch.source, id, epoch: epoch || batch.watermark!.epoch }));
    if (acknowledgements.length)
      await db('TBMailAck').insert(acknowledgements).onConflict(['source', 'epoch', 'id']).ignore();
  }
  return { disabled: false, polled: batch.polled, stored, skipped: batch.polled - stored };
}

export async function prepareMailAttachments(raw: Buffer, evidenceDir: string) {
  const mail = parseRfc822(raw);
  const files = [];
  for (const file of mail.attachments) {
    const sha256 = await writeBytes(evidenceDir, file.bytes);
    const read = await readAttachment(file.bytes, file.mimeType, file.filename);
    files.push({
      sha256, filename: file.filename, mimeType: file.mimeType, bytes: file.bytes.length,
      text: read.text, read,
    });
  }
  return { text: mail.text, files };
}

export async function listMail(
  db: Knex,
  payload: { limit: number; offset: number },
) {
  const query = db('TBMailMessage');
  const count = await query.clone().count({ count: '*' }).first();
  const records = await query
    .clone()
    .orderBy('created', 'desc')
    .limit(payload.limit)
    .offset(payload.offset);
  return {
    records,
    total: Number(count?.count || 0),
    limit: payload.limit,
    offset: payload.offset,
  };
}

export async function ingestEvidence(
  db: Knex,
  actor: Actor,
  evidenceDir: string,
  payload: {
    filename: string;
    mimeType: string;
    contentBase64: string;
    messageId?: string;
    subject?: string;
    fromAddr?: string;
    toAddr?: string;
  },
) {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(payload.contentBase64, 'base64');
  } catch {
    throw invalid('invalid_request', 'contentBase64 is not valid');
  }
  if (!bytes.length) throw invalid('invalid_request', 'File is empty');
  const sha256 = await writeBytes(evidenceDir, bytes);
  if (payload.messageId) {
    const existing = await db('TBMailMessage')
      .where({ messageId: payload.messageId })
      .first();
    if (!existing) {
      await db('TBMailMessage').insert({
        messageId: payload.messageId,
        subject: payload.subject || '',
        fromAddr: payload.fromAddr || '',
        toAddr: payload.toAddr || '',
        received: new Date().toISOString(),
        extractedText: (await readAttachment(bytes, payload.mimeType, payload.filename)).text,
        actor: actor.id,
        created: new Date().toISOString(),
      });
    }
  }
  const id = await upsertEvidence(db, actor, {
    sha256,
    filename: payload.filename,
    mimeType: payload.mimeType,
    bytes: bytes.length,
    extractedText: (await readAttachment(bytes, payload.mimeType, payload.filename)).text,
    messageId: payload.messageId || null,
  });
  if (payload.messageId) {
    const draft = await db('TBExpenseDraft').where({ messageId: payload.messageId }).select('id').first();
    if (!draft) {
      const now = new Date().toISOString();
      await db('TBMailIntake').insert({
        messageId: payload.messageId, actor: actor.id, state: 'queued', available: now, updated: now,
      }).onConflict('messageId').ignore();
    }
  }
  return { id, sha256, filename: payload.filename, bytes: bytes.length };
}

export async function listEvidence(
  db: Knex,
  payload: {
    messageId?: string;
    schema?: string;
    recordName?: string;
    limit: number;
    offset: number;
  },
) {
  let query = payload.messageId ? mailEvidence(db, payload.messageId) : db('TBEvidence');
  if (payload.schema && payload.recordName) {
    const links = db('TBEvidenceLink')
      .select('evidenceId')
      .where({ schema: payload.schema, recordName: payload.recordName });
    query = query.whereIn('id', links);
  }
  const count = await query.clone().count({ count: '*' }).first();
  const records = await query
    .clone()
    .orderBy('created', 'desc')
    .limit(payload.limit)
    .offset(payload.offset);
  return {
    records,
    total: Number(count?.count || 0),
    limit: payload.limit,
    offset: payload.offset,
  };
}

export async function getEvidence(db: Knex, evidenceDir: string, id: string) {
  const row = (await db('TBEvidence').where({ id }).first()) as
    | {
        id: string;
        sha256: string;
        filename: string;
        mimeType: string;
        bytes: number;
        extractedText: string;
        messageId: string | null;
        created: string;
      }
    | undefined;
  if (!row) throw new AppError(404, 'not_found', 'Evidence does not exist');
  const bytes = await readFile(path.join(evidenceDir, row.sha256));
  return {
    ...row,
    contentBase64: bytes.toString('base64'),
  };
}

export async function attachEvidence(
  db: Knex,
  actor: Actor,
  payload: { evidenceId: string; schema: string; recordName: string },
) {
  if (!isEvidenceSchema(payload.schema))
    throw invalid('invalid_request', 'This record type cannot hold evidence');
  const evidence = await db('TBEvidence').where({ id: payload.evidenceId }).first();
  if (!evidence) throw new AppError(404, 'not_found', 'Evidence does not exist');
  await requireTarget(db, payload.schema, payload.recordName);
  const existing = await db('TBEvidenceLink')
    .where({
      evidenceId: payload.evidenceId,
      schema: payload.schema,
      recordName: payload.recordName,
    })
    .first();
  if (existing) return { id: existing.id, evidenceId: payload.evidenceId };
  const id = randomUUID();
  try {
    await db('TBEvidenceLink').insert({
      id,
      evidenceId: payload.evidenceId,
      schema: payload.schema,
      recordName: payload.recordName,
      actor: actor.id,
      created: new Date().toISOString(),
    });
  } catch (error) {
    if (!String(error).includes('UNIQUE')) throw error;
    const row = await db('TBEvidenceLink')
      .where({
        evidenceId: payload.evidenceId,
        schema: payload.schema,
        recordName: payload.recordName,
      })
      .first();
    return { id: row?.id, evidenceId: payload.evidenceId };
  }
  return { id, evidenceId: payload.evidenceId };
}

export async function detachEvidence(
  db: Knex,
  payload: { evidenceId: string; schema: string; recordName: string },
) {
  const deleted = await db('TBEvidenceLink')
    .where({
      evidenceId: payload.evidenceId,
      schema: payload.schema,
      recordName: payload.recordName,
    })
    .del();
  if (!deleted) throw new AppError(404, 'not_found', 'Evidence link does not exist');
  return { detached: true };
}
