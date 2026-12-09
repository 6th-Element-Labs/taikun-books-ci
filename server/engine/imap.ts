import tls from 'node:tls';
import { createHash } from 'node:crypto';
import { AppError } from '../contracts';
import type { MailboxMessage, MailboxPort, MailCursor } from './mailbox';

function mailUnavailable(message: string) {
  return new AppError(503, 'mail_unavailable', message);
}

type ImapOptions = {
  host: string;
  user: string;
  password: string;
  folder: string;
  mailAddress: string;
  port?: number;
};

function quote(value: string) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

class ImapSession {
  private buf = Buffer.alloc(0);
  private seq = 0;
  constructor(private socket: tls.TLSSocket) {
    socket.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
    });
  }

  private waitData() {
    if (this.socket.destroyed) return Promise.reject(new Error('IMAP connection closed'));
    return new Promise<void>((resolve, reject) => {
      const onData = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onClose = () => {
        cleanup();
        reject(new Error('IMAP connection closed'));
      };
      const cleanup = () => {
        this.socket.off('data', onData);
        this.socket.off('error', onError);
        this.socket.off('close', onClose);
      };
      this.socket.once('data', onData);
      this.socket.once('error', onError);
      this.socket.once('close', onClose);
    });
  }

  private async readLine() {
    while (true) {
      const idx = this.buf.indexOf('\n');
      if (idx >= 0) {
        const line = this.buf.subarray(0, idx).toString('utf8').replace(/\r$/, '');
        this.buf = this.buf.subarray(idx + 1);
        return line;
      }
      await this.waitData();
    }
  }

  private async readBytes(count: number) {
    if (!Number.isSafeInteger(count) || count > maxMailBytes)
      throw new Error('IMAP literal exceeds the accepted message size');
    while (this.buf.length < count) await this.waitData();
    const out = this.buf.subarray(0, count);
    this.buf = this.buf.subarray(count);
    return Buffer.from(out);
  }

  async greeting() {
    const line = await this.readLine();
    if (!/^\* OK/i.test(line)) throw new Error(line || 'IMAP greeting failed');
  }

  async command(text: string) {
    this.seq += 1;
    const tag = `A${String(this.seq).padStart(4, '0')}`;
    this.socket.write(`${tag} ${text}\r\n`);
    const untagged: string[] = [];
    const literals: Buffer[] = [];
    while (true) {
      const line = await this.readLine();
      const literal = line.match(/\{(\d+)\}$/);
      if (literal) {
        const bytes = await this.readBytes(Number(literal[1]));
        literals.push(bytes);
        await this.readLine();
        continue;
      }
      if (line.startsWith(tag + ' ')) {
        if (!/ OK /i.test(line)) throw new Error(line);
        return { untagged, literals, tagged: line };
      }
      untagged.push(line);
    }
  }

  end() {
    this.socket.destroy();
  }
}

async function connect(opts: ImapOptions) {
  const socket = tls.connect({
    host: opts.host,
    port: opts.port ?? 993,
    servername: opts.host,
  });
  socket.setTimeout(10000, () => socket.destroy(new Error('IMAP timed out')));
  socket.on('error', () => {}); // Specific command waits handle transport failures.
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('secureConnect', resolve);
      socket.once('error', reject);
    });
    const session = new ImapSession(socket);
    await session.greeting();
    return session;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function withMailbox<T>(
  opts: ImapOptions,
  work: (session: ImapSession, epoch: string) => Promise<T>,
) {
  let session: ImapSession | undefined;
  try {
    session = await connect(opts);
    await session.command(`LOGIN ${quote(opts.user)} ${quote(opts.password)}`);
    const selected = await session.command(`SELECT ${quote(opts.folder)}`);
    const epoch = [...selected.untagged, selected.tagged]
      .map((line) => line.match(/\[UIDVALIDITY (\d+)\]/i)?.[1]).find(Boolean);
    if (!epoch) throw new Error('IMAP mailbox omitted its UID validity');
    const result = await work(session, epoch);
    await session.command('LOGOUT').catch(() => {});
    return result;
  } catch {
    throw mailUnavailable('Could not read or acknowledge the Books mailbox');
  } finally {
    session?.end();
  }
}

const maxMailBatch = 12;
const maxMailBytes = 12 * 1024 * 1024;

export function imapMailbox(opts: ImapOptions): MailboxPort {
  function read(cursor?: MailCursor, unseenOnly = false) {
    return withMailbox(opts, async (session, epoch) => {
      const to = quote(opts.mailAddress);
      const last = cursor?.epoch === epoch ? BigInt(cursor.uid) : 0n;
      const range = unseenOnly ? 'UNSEEN' : `UID ${last + 1n}:*`;
      const search = await session.command(
        `UID SEARCH ${range} OR OR TO ${to} CC ${to} OR HEADER Delivered-To ${to} HEADER X-Original-To ${to}`,
      );
      const ids = search.untagged.flatMap((line) =>
        (line.match(/^\* SEARCH\s*(.*)$/i)?.[1] || '').split(/\s+/)
          .filter((id) => /^\d+$/.test(id) && BigInt(id) > last));
      ids.sort((left, right) => Number(BigInt(left) - BigInt(right)));
      const messages: MailboxMessage[] = [];
      let bytes = 0;
      for (const id of ids.slice(0, maxMailBatch)) {
        const sizes = await session.command(`UID FETCH ${id} (RFC822.SIZE)`);
        const size = sizes.untagged.map((line) => line.match(/RFC822\.SIZE (\d+)/i)?.[1]).find(Boolean);
        if (!size) throw new Error('Mailbox omitted message size');
        const oversized = Number(size) > maxMailBytes;
        const fetched = await session.command(`UID FETCH ${id} (BODY.PEEK[${oversized ? 'HEADER' : ''}])`);
        const raw = fetched.literals[0];
        if (!raw) throw new Error('Mailbox did not return the selected message');
        messages.push({ id, raw, epoch, oversized });
        bytes += raw.length;
        if (bytes >= maxMailBytes) break;
      }
      return { epoch, messages };
    });
  }
  return {
    configured: true,
    mailAddress: opts.mailAddress,
    imapUser: opts.user,
    sourceKey: createHash('sha256')
      .update(JSON.stringify([opts.host, opts.user, opts.folder, opts.mailAddress])).digest('hex'),
    fetchSince: read,
    async fetchUnseen() { return (await read(undefined, true)).messages; },
    acknowledge(messages) {
      if (!messages.length) return Promise.resolve();
      return withMailbox(opts, async (session, epoch) => {
        const ids = messages.filter((mail) => mail.epoch === epoch && /^\d+$/.test(mail.id)).map((mail) => mail.id);
        if (ids.length) await session.command(`UID STORE ${ids.join(',')} +FLAGS.SILENT (\\Seen)`);
      });
    },
  };
}
