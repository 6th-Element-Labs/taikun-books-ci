import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import { createEngine } from '../engine.cjs';
import { Actor } from '../contracts';
import { createApplication } from '../application';
import { sendSmtp } from '../smtp';

const admin: Actor = {
  id: 'owner',
  role: 'admin',
  kind: 'human',
  companyId: 'taikun',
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

async function json(base: string, url: string, init: RequestInit & { cookie?: string } = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type') && init.body) headers.set('content-type', 'application/json');
  if (init.method && init.method !== 'GET' && !headers.has('origin'))
    headers.set('origin', base);
  if (init.cookie) headers.set('cookie', init.cookie);
  const response = await fetch(base + url, { ...init, headers });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body, headers: response.headers };
}

function cookieFrom(headers: Headers) {
  const raw = headers.get('set-cookie') || '';
  const match = raw.match(/books_session=([^;]+)/);
  assert.ok(match, 'missing books_session cookie');
  return `books_session=${match[1]}`;
}

test('forgot password emails a one-hour link and the link sets a new password', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-u3-'));
  const sent: Array<{ to: string; resetUrl: string; expires: string }> = [];
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  await writeFile(
    path.join(dir, 'auth.json'),
    JSON.stringify({
      principals: [
        {
          id: 'owner',
          role: 'admin',
          kind: 'human',
          companyId: 'taikun',
          tokenHash: 'a'.repeat(64),
        },
      ],
    }),
  );
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server: Server = await new Promise((resolve) => {
    const listener = createApplication({
      engine,
      authFile: path.join(dir, 'auth.json'),
      webDir: path.resolve('web'),
      origin,
      sendPasswordReset: async (message) => {
        sent.push(message);
      },
    }).listen(port, '127.0.0.1', () => resolve(listener));
  });
  try {
    await engine.call(admin, 'user.create', {
      username: 'steve',
      email: 'steve@example.com',
      displayName: 'Steve',
      password: 'old-password-1',
      groups: ['admin'],
      idempotencyKey: 'u3-create-steve',
    });
    await engine.call(admin, 'user.create', {
      username: 'idle',
      email: 'idle@example.com',
      displayName: 'Idle',
      password: 'old-password-1',
      groups: ['receipts'],
      idempotencyKey: 'u3-create-idle',
    });
    await engine.call(admin, 'user.disable', {
      id: 'idle',
      idempotencyKey: 'u3-disable-idle',
    });

    const unknown = await json(origin, '/api/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'missing@example.com' }),
    });
    assert.equal(unknown.status, 200);
    assert.deepEqual(unknown.body, { ok: true });
    assert.equal(sent.length, 0);

    const disabled = await json(origin, '/api/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'idle@example.com' }),
    });
    assert.equal(disabled.status, 200);
    assert.equal(sent.length, 0);

    const first = await json(origin, '/api/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'STEVE@example.com' }),
    });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, { ok: true });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'steve@example.com');
    assert.match(sent[0].resetUrl, new RegExp(`^${origin}/#reset/`));
    assert.ok(Date.parse(sent[0].expires) - Date.now() > 50 * 60 * 1000);
    assert.equal(JSON.stringify(first.body).includes(sent[0].resetUrl), false);
    const firstToken = sent[0].resetUrl.split('#reset/')[1];

    const second = await json(origin, '/api/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'steve@example.com' }),
    });
    assert.equal(second.status, 200);
    const token = sent[1].resetUrl.split('#reset/')[1];
    const superseded = await json(origin, '/api/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token: firstToken, password: 'another-password-1' }),
    });
    assert.equal(superseded.status, 400);

    const login = await json(origin, '/api/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'steve@example.com', password: 'old-password-1' }),
    });
    assert.equal(login.status, 200);
    const cookie = cookieFrom(login.headers);

    const reset = await json(origin, '/api/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, new_password: 'new-password-1' }),
    });
    assert.equal(reset.status, 200);
    assert.equal(reset.body.success, true);
    const stale = await json(origin, '/api/session', { cookie });
    assert.equal(stale.status, 401);
    const reused = await json(origin, '/api/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, password: 'newer-password-1' }),
    });
    assert.equal(reused.status, 400);
    const oldLogin = await json(origin, '/api/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'steve@example.com', password: 'old-password-1' }),
    });
    assert.equal(oldLogin.status, 401);
    const newLogin = await json(origin, '/api/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'steve@example.com', password: 'new-password-1' }),
    });
    assert.equal(newLogin.status, 200);

    const raw = new Database(path.join(dir, 'books.sqlite'));
    raw
      .prepare(`update TBPasswordReset set expires = '2000-01-01T00:00:00.000Z', usedAt = ''`)
      .run();
    raw.close();
    await assert.rejects(
      () => engine.resetPasswordWithToken(token, 'newer-password-1'),
      (error: { status?: number }) => error.status === 400,
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('forgot password stays quiet when mail is not configured', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-u3-nomail-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  await writeFile(
    path.join(dir, 'auth.json'),
    JSON.stringify({
      principals: [
        {
          id: 'owner',
          role: 'admin',
          kind: 'human',
          companyId: 'taikun',
          tokenHash: 'b'.repeat(64),
        },
      ],
    }),
  );
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server: Server = await new Promise((resolve) => {
    const listener = createApplication({
      engine,
      authFile: path.join(dir, 'auth.json'),
      webDir: path.resolve('web'),
      origin,
    }).listen(port, '127.0.0.1', () => resolve(listener));
  });
  try {
    await engine.call(admin, 'user.update', {
      id: 'owner',
      email: 'owner@example.com',
      idempotencyKey: 'u3-owner-email',
    });
    const bad = await json(origin, '/api/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'not-an-email' }),
    });
    assert.equal(bad.status, 400);
    const response = await json(origin, '/api/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'owner@example.com' }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { ok: true });
    const raw = new Database(path.join(dir, 'books.sqlite'));
    const count = raw.prepare('select count(*) as n from TBPasswordReset').get() as { n: number };
    raw.close();
    assert.equal(count.n, 0);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('password reset mail speaks SMTP with STARTTLS', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-u3-smtp-'));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-keyout',
    key,
    '-out',
    cert,
    '-days',
    '1',
    '-nodes',
    '-subj',
    '/CN=127.0.0.1',
  ]);
  const keyPem = await readFile(key);
  const certPem = await readFile(cert);
  const received: string[] = [];
  const server = net.createServer((socket) => {
    let secure: net.Socket = socket;
    let buffer = '';
    let mode: 'command' | 'data' | 'user' | 'pass' = 'command';
    const write = (line: string) => secure.write(`${line}\r\n`);
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (mode === 'data') {
        const end = buffer.indexOf('\r\n.\r\n');
        if (end < 0) return;
        received.push(buffer.slice(0, end));
        buffer = buffer.slice(end + 5);
        mode = 'command';
        write('250 OK');
        return;
      }
      while (buffer.includes('\r\n')) {
        const cut = buffer.indexOf('\r\n');
        const line = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        if (mode === 'user') {
          mode = 'pass';
          write('334 UGFzc3dvcmQ6');
          continue;
        }
        if (mode === 'pass') {
          mode = 'command';
          write('235 OK');
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO')) {
          if (secure === socket) write('250-localhost\r\n250-STARTTLS\r\n250 AUTH LOGIN');
          else write('250-localhost\r\n250 AUTH PLAIN');
        } else if (upper === 'STARTTLS') {
          write('220 Ready');
          socket.removeListener('data', onData);
          const upgraded = new tls.TLSSocket(socket, {
            isServer: true,
            key: keyPem,
            cert: certPem,
          });
          secure = upgraded;
          buffer = '';
          upgraded.on('data', onData);
        } else if (upper.startsWith('AUTH PLAIN')) write('235 OK');
        else if (upper === 'AUTH LOGIN') {
          mode = 'user';
          write('334 VXNlcm5hbWU6');
        } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) write('250 OK');
        else if (upper === 'DATA') {
          mode = 'data';
          write('354 Go');
        } else if (upper === 'QUIT') {
          write('221 Bye');
          secure.end();
        } else write('500 unsupported');
      }
    };
    write('220 localhost ESMTP');
    socket.on('data', onData);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    await sendSmtp({
      host: '127.0.0.1',
      port,
      user: 'atlas@example.com',
      password: 'app-password',
      from: 'books@example.com',
      to: 'steve@example.com',
      subject: 'Reset your Taikun Books password',
      text: 'Open this link:\nhttp://127.0.0.1/#reset/token\n',
      tls: { rejectUnauthorized: false },
    });
    assert.equal(received.length, 1);
    assert.match(received[0], /To: steve@example.com/);
    assert.match(received[0], /http:\/\/127\.0\.0\.1\/#reset\/token/);
    assert.doesNotMatch(received[0], /app-password/);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(dir, { recursive: true, force: true });
  }
});

test('invite-only domain sign-in requires mailbox verification and invalidates replaced credentials', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-domain-auth-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  const origin = `http://127.0.0.1:${await freePort()}`;
  const sent: Array<{ to: string; resetUrl: string }> = [];
  const server = await new Promise<Server>((resolve) => {
    const listener = createApplication({
      engine,
      authFile: path.join(dir, 'auth.json'),
      webDir: path.resolve('web'),
      origin,
      allowedLoginDomains: ['taikunai.com'],
      allowPublicSignup: true,
      sendPasswordReset: async (message) => { sent.push(message); },
    }).listen(Number(new URL(origin).port), '127.0.0.1', () => resolve(listener));
  });
  const post = (route: string, payload: Record<string, unknown>) =>
    json(origin, route, { method: 'POST', body: JSON.stringify(payload) });
  const login = (email: string, password: string) => post('/api/login', { email, password });
  const verifyMailbox = async (email: string, password: string) => {
    const reset = await post('/api/forgot-password', { email });
    assert.equal(reset.status, 200);
    const last = sent.at(-1)!;
    assert.equal(last.to, email);
    const confirmed = await post('/api/reset-password', { token: last.resetUrl.split('/').at(-1), password });
    assert.equal(confirmed.status, 200);
  };

  try {
    for (const [username, email] of [
      ['internal', 'internal@taikunai.com'],
      ['external', 'external@taikunai.com.example.test'],
    ]) {
      await engine.call(admin, 'user.create', {
        username, email, password: 'known-test-password', idempotencyKey: 'domain-fixture-' + username,
      });
    }
    assert.deepEqual((await json(origin, '/api/auth-policy')).body, { publicSignup: false });
    assert.equal((await post('/api/signup', {
      email: 'never@taikunai.com', displayName: 'Rejected', password: 'test-password-1',
    })).status, 403);
    assert.equal((await login('internal@taikunai.com', 'known-test-password')).status, 403);
    await verifyMailbox('internal@taikunai.com', 'verified-test-password');
    const ok = await login('internal@taikunai.com', 'verified-test-password');
    assert.equal(ok.status, 200);
    assert.equal(ok.body.user.emailVerified, true);
    const session = cookieFrom(ok.headers);
    await verifyMailbox('external@taikunai.com.example.test', 'verified-other-password');
    assert.equal((await login('external@taikunai.com.example.test', 'verified-other-password')).status, 403);
    await engine.call(admin, 'user.update', {
      id: 'internal', email: 'changed@taikunai.com', idempotencyKey: 'domain-fixture-email-change',
    });
    assert.equal((await json(origin, '/api/session', { cookie: session })).status, 401);
    assert.equal((await login('changed@taikunai.com', 'verified-test-password')).status, 403);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()));
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
