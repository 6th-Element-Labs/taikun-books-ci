import net from 'node:net';
import tls from 'node:tls';

const SMTP_TIMEOUT_MS = 20_000;

export type SmtpMessage = {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  tls?: tls.ConnectionOptions;
  requireTls?: boolean;
};

export type PasswordResetMail = {
  to: string;
  resetUrl: string;
  expires: string;
};

function assertAddress(value: string, label: string) {
  if (!/^[^\s@<>"]+@[^\s@<>"]+$/.test(value) || /[\r\n]/.test(value))
    throw new Error(`Invalid ${label}`);
}

class LineReader {
  private buffer = '';
  private pending: string[] = [];
  private waiters: Array<{
    resolve: (line: string) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  constructor(private socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => this.push(chunk.toString('utf8')));
    socket.on('error', (error) => this.fail(error));
    socket.on('end', () => this.fail(new Error('SMTP connection closed')));
  }
  detach() {
    this.socket.removeAllListeners('data');
    this.socket.removeAllListeners('error');
    this.socket.removeAllListeners('end');
  }
  private fail(error: Error) {
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
  private push(text: string) {
    this.buffer += text;
    while (true) {
      const index = this.buffer.indexOf('\r\n');
      if (index < 0) break;
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 2);
      const waiter = this.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(line);
      } else this.pending.push(line);
    }
  }
  read(): Promise<string> {
    const queued = this.pending.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SMTP timed out')), SMTP_TIMEOUT_MS);
      this.waiters.push({ resolve, reject, timer });
    });
  }
}

async function readReply(reader: LineReader) {
  const lines: string[] = [];
  while (true) {
    const line = await reader.read();
    const match = /^(\d{3})([ -])(.*)$/.exec(line);
    if (!match) throw new Error('SMTP protocol error');
    lines.push(match[3]);
    if (match[2] === ' ') return { code: Number(match[1]), lines };
  }
}

function expect(reply: { code: number }, codes: number[]) {
  if (!codes.includes(reply.code)) throw new Error(`SMTP ${reply.code}`);
}

function command(socket: net.Socket, line: string) {
  socket.write(`${line}\r\n`);
}

function dotStuff(text: string) {
  return text.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
}

export async function sendSmtp(message: SmtpMessage): Promise<void> {
  assertAddress(message.from, 'from address');
  assertAddress(message.to, 'to address');
  if (/[\r\n]/.test(message.subject) || message.subject.length > 200)
    throw new Error('Invalid subject');
  const socket = net.connect({ host: message.host, port: message.port });
  socket.setTimeout(SMTP_TIMEOUT_MS);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  let reader = new LineReader(socket);
  let current: net.Socket = socket;
  try {
    expect(await readReply(reader), [220]);
    command(current, 'EHLO taikun-books');
    let greeting = await readReply(reader);
    expect(greeting, [250]);
    if (greeting.lines.join('\n').toUpperCase().includes('STARTTLS')) {
      command(current, 'STARTTLS');
      expect(await readReply(reader), [220]);
      reader.detach();
      const servername = net.isIP(message.host) ? undefined : message.host;
      current = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const secure = tls.connect(
          {
            socket,
            ...(servername ? { servername } : {}),
            rejectUnauthorized: true,
            ...message.tls,
          },
          () => resolve(secure),
        );
        secure.once('error', reject);
      });
      reader = new LineReader(current);
      command(current, 'EHLO taikun-books');
      greeting = await readReply(reader);
      expect(greeting, [250]);
    } else if (message.requireTls) {
      throw new Error('The Books SMTP server must support STARTTLS.');
    }
    const features = greeting.lines.join('\n').toUpperCase();
    if (features.includes('PLAIN')) {
      const token = Buffer.from(`\0${message.user}\0${message.password}`).toString('base64');
      command(current, `AUTH PLAIN ${token}`);
      expect(await readReply(reader), [235]);
    } else if (features.includes('LOGIN')) {
      command(current, 'AUTH LOGIN');
      expect(await readReply(reader), [334]);
      command(current, Buffer.from(message.user).toString('base64'));
      expect(await readReply(reader), [334]);
      command(current, Buffer.from(message.password).toString('base64'));
      expect(await readReply(reader), [235]);
    } else {
      throw new Error('SMTP AUTH is not available');
    }
    command(current, `MAIL FROM:<${message.from}>`);
    expect(await readReply(reader), [250]);
    command(current, `RCPT TO:<${message.to}>`);
    expect(await readReply(reader), [250, 251]);
    command(current, 'DATA');
    expect(await readReply(reader), [354]);
    const payload = [
      `From: Taikun Books <${message.from}>`,
      `To: ${message.to}`,
      `Subject: ${message.subject}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      `Date: ${new Date().toUTCString()}`,
      '',
      dotStuff(message.text),
      '.',
      '',
    ].join('\r\n');
    current.write(payload);
    expect(await readReply(reader), [250]);
    command(current, 'QUIT');
  } finally {
    current.destroy();
  }
}

export function passwordResetText(resetUrl: string) {
  return [
    'We received a request to reset your Taikun Books password.',
    '',
    'Open this link to choose a new password. It expires in 1 hour:',
    resetUrl,
    '',
    'If you did not ask for this, you can ignore this message.',
  ].join('\n');
}

export function passwordResetSenderFromEnv():
  | ((message: PasswordResetMail) => Promise<void>)
  | undefined {
  const user = process.env.BOOKS_SMTP_USER || process.env.BOOKS_IMAP_USER || '';
  const password = process.env.BOOKS_SMTP_PASSWORD || process.env.BOOKS_IMAP_PASSWORD || '';
  if (!user || !password) return undefined;
  const host = process.env.BOOKS_SMTP_HOST || 'smtp.gmail.com';
  const port = Number(process.env.BOOKS_SMTP_PORT || 587);
  const from = process.env.BOOKS_MAIL_FROM || user;
  return (message) =>
    sendSmtp({
      host,
      port,
      user,
      password,
      requireTls: process.env.BOOKS_REQUIRE_SMTP_TLS === '1',
      from,
      to: message.to,
      subject: 'Reset your Taikun Books password',
      text: passwordResetText(message.resetUrl),
    });
}
