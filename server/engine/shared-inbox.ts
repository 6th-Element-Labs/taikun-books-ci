import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { link, mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { MailboxMessage } from './mailbox';
import { parseRfc822, type ParsedMail } from './rfc822';

const email = z.string().email().transform((value) => value.toLowerCase());
const configSchema = z.object({
  spool: z.string().refine(path.isAbsolute),
  localSenders: z.array(email).min(1),
  destinations: z.array(z.object({
    sender: email,
    origin: z.string().url().refine((value) => {
      const url = new URL(value);
      return url.protocol === 'https:' && value === url.origin;
    }),
    tokenFile: z.string().refine(path.isAbsolute),
  }).strict()).min(1),
}).strict();

type InboxConfig = z.infer<typeof configSchema>;
type Destination = InboxConfig['destinations'][number];
type Job = { sender: string; raw: string; origin?: string; oversized?: boolean };

export type SharedInbox = {
  stage(source: MailboxMessage, mail: ParsedMail): Promise<boolean>;
  flush(): Promise<void>;
};

function senderAddress(header: string) {
  const trimmed = header.trim();
  const match = trimmed.match(/^(?:[^<>]*<([^<>]+)>|([^<>\s]+))$/);
  const address = (match?.[1] || match?.[2] || '').toLowerCase();
  return email.safeParse(address).success ? address : '';
}

function gmailAuthenticated(raw: Buffer, sender: string) {
  const headers = raw.subarray(0, 128 * 1024).toString('latin1').split(/\r?\n\r?\n/, 1)[0]
    .replace(/\r?\n[ \t]+/g, ' ');
  if ((headers.match(/^From:/gim) || []).length !== 1) return false;
  const result = headers.split(/\r?\n/).find((line) =>
    /^Authentication-Results:\s*mx\.google\.com\s*;/i.test(line));
  const domain = sender.split('@').at(-1);
  return Boolean(result?.split(';').some((item) => {
    const verdict = item.trim().toLowerCase();
    if (verdict.startsWith('dmarc=pass ')) {
      return verdict.match(/\bheader\.from=([^\s;]+)/)?.[1] === domain;
    }
    if (verdict.startsWith('dkim=pass ')) {
      return verdict.match(/\bheader\.i=@([^\s;]+)/)?.[1] === domain;
    }
    if (verdict.startsWith('spf=pass ')) {
      return verdict.match(/\bsmtp\.mailfrom=([^\s;]+)/)?.[1]?.split('@').at(-1) === domain;
    }
    return false;
  }));
}

function jobKey(source: MailboxMessage) {
  return createHash('sha256').update(source.raw).digest('hex');
}

async function exists(filename: string) {
  try {
    await stat(filename);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

async function putOnce(filename: string, content: string) {
  const temp = filename + '.' + randomUUID() + '.tmp';
  const key = await open(temp, 'wx', 0o600);
  try {
    try {
      await key.writeFile(content);
      await key.sync();
    } finally {
      await key.close();
    }
    try {
      await link(temp, filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const directory = await open(path.dirname(filename), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await unlink(temp);
  }
}

const maxEncodedAttachment = 6_000_000;

async function deliver(destination: Destination, id: string, raw: Buffer, sender: string, request: typeof fetch) {
  const token = (await readFile(destination.tokenFile, 'utf8')).trim();
  if (!token) throw new Error('Shared inbox destination token is empty');
  const mail = parseRfc822(raw);
  const files = mail.attachments.length
    ? mail.attachments
    : [{ filename: 'forwarded-email.txt', mimeType: 'text/plain', bytes: Buffer.from(mail.text) }];
  if (files.some(({ bytes }) => !bytes.length || 4 * Math.ceil(bytes.length / 3) > maxEncodedAttachment)) {
    return false;
  }
  for (const [index, file] of files.entries()) {
    const delivery = `shared-inbox:${id}:${index}`;
    const response = await request(destination.origin + '/api/v1/operations/evidence.ingest', {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        filename: file.filename.slice(0, 160),
        mimeType: file.mimeType.slice(0, 160),
        contentBase64: file.bytes.toString('base64'),
        messageId: delivery,
        subject: mail.subject.slice(0, 300),
        fromAddr: sender,
        toAddr: mail.to.slice(0, 300),
        idempotencyKey: delivery,
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Shared inbox delivery failed with HTTP ${response.status}`);
    }
    const result = await response.json() as { result?: { id?: string }; receipt?: { id?: string } };
    if (!result.result?.id || !result.receipt?.id) throw new Error('Shared inbox delivery did not return an evidence receipt');
  }
  return true;
}

export function createSharedInbox(config: InboxConfig, request: typeof fetch = fetch): SharedInbox {
  const local = new Set(config.localSenders);
  const destinations = new Map(config.destinations.map((destination) => [destination.sender, destination]));
  if (destinations.size !== config.destinations.length || [...destinations.keys()].some((sender) => local.has(sender))) {
    throw new Error('Each shared inbox sender must have exactly one destination');
  }

  let running: Promise<void> | undefined;
  return {
    async stage(source, mail) {
      const sender = senderAddress(mail.from);
      if (local.has(sender)) return false;
      const destination = destinations.get(sender);
      const authorized = destination && !source.oversized && gmailAuthenticated(source.raw, sender);
      const state = authorized ? 'pending' : 'held';
      await mkdir(config.spool, { recursive: true, mode: 0o700 });
      const id = jobKey(source);
      if (authorized && await exists(path.join(config.spool, id + '.delivered'))) {
        return true;
      }
      const job: Job = { sender, raw: source.raw.toString('base64'), origin: destination?.origin,
        ...(source.oversized ? { oversized: true } : {}) };
      await putOnce(path.join(config.spool, id + '.' + state), JSON.stringify(job));
      return true;
    },
    flush() {
      if (running) return running;
      running = (async () => {
        await mkdir(config.spool, { recursive: true, mode: 0o700 });
        const jobs = (await readdir(config.spool)).filter((name) => name.endsWith('.pending')).slice(0, 25);
        for (const name of jobs) {
          const filename = path.join(config.spool, name);
          try {
            const id = name.slice(0, -'.pending'.length);
            if (await exists(path.join(config.spool, id + '.delivered'))) {
              await unlink(filename);
              continue;
            }
            const job = JSON.parse(await readFile(filename, 'utf8')) as Job;
            const destination = destinations.get(job.sender);
            const sent = destination?.origin === job.origin && destination
              ? await deliver(destination, id, Buffer.from(job.raw, 'base64'), job.sender, request)
              : false;
            if (sent) {
              await putOnce(path.join(config.spool, id + '.delivered'), JSON.stringify({
                sender: job.sender, origin: job.origin, deliveredAt: new Date().toISOString(),
              }));
              await unlink(filename);
            } else {
              await rename(filename, path.join(config.spool, id + '.held'));
            }
          } catch (error) {
            console.error('Shared inbox retry pending:', (error as Error).message);
          }
        }
      })().finally(() => { running = undefined; });
      return running;
    },
  };
}

export function sharedInboxFromEnv(env: NodeJS.ProcessEnv): SharedInbox | undefined {
  const file = env.BOOKS_SHARED_INBOX_CONFIG?.trim();
  if (file) return createSharedInbox(configSchema.parse(JSON.parse(readFileSync(file, 'utf8'))));
}
