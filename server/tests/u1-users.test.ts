import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'os';
import path from 'node:path';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createEngine } from '../engine.cjs';
import { Actor } from '../contracts';
import { createApplication } from '../application';
import { hashPassword, verifyPassword } from '../identity';

const admin: Actor = {
  id: 'owner',
  role: 'admin',
  kind: 'human',
  companyId: 'taikun',
};
const setup = {
  companyName: 'Test Company',
  fullname: 'Test Admin',
  email: 'owner@example.com',
  bankName: 'Test Bank',
  fiscalYearStart: '2026-01-01',
  fiscalYearEnd: '2026-12-31',
  idempotencyKey: 'u1-setup',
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

async function listen(engine: Awaited<ReturnType<typeof createEngine>>, authFile: string) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server: Server = await new Promise((resolve) => {
    const listener = createApplication({
      engine,
      authFile,
      webDir: path.resolve('web'),
      origin,
    }).listen(port, '127.0.0.1', () => resolve(listener));
  });
  return { base: origin, server };
}

async function closeServer(server: Server) {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

async function json(
  base: string,
  url: string,
  init: RequestInit & { cookie?: string; csrf?: string } = {},
) {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type') && init.body) headers.set('content-type', 'application/json');
  if (init.method && init.method !== 'GET' && !headers.has('origin'))
    headers.set('origin', base);
  if (init.cookie) headers.set('cookie', init.cookie);
  if (init.csrf) headers.set('x-csrf-token', init.csrf);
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

test('password hash matches the Plan pbkdf2 format and verifies', () => {
  const encoded = hashPassword('correct-horse');
  assert.match(encoded, /^pbkdf2_sha256\$210000\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
  assert.equal(verifyPassword('correct-horse', encoded), true);
  assert.equal(verifyPassword('wrong-password', encoded), false);
  assert.equal(verifyPassword('correct-horse', 'not-a-hash'), false);
});

test('password login, CSRF, submitter isolation, invite, disable, and migrated tokens', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-u1-'));
  const token = randomBytes(32).toString('base64url');
  await writeFile(
    path.join(dir, 'auth.json'),
    JSON.stringify({
      principals: [
        {
          id: 'owner',
          role: 'admin',
          kind: 'human',
          companyId: 'taikun',
          tokenHash: createHash('sha256').update(token).digest('hex'),
        },
      ],
    }) + '\n',
    { mode: 0o600 },
  );
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  const { base, server } = await listen(engine, path.join(dir, 'auth.json'));
  try {
    await engine.call(admin, 'company.configure', setup);
    await engine.call(admin, 'user.resetPassword', {
      id: 'owner',
      password: 'owner-password-1',
      idempotencyKey: 'u1-owner-pw',
    });
    const migrated = await json(base, '/api/v1/operations/company.status', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: '{}',
    });
    assert.equal(migrated.status, 200, JSON.stringify(migrated.body));
    assert.equal(migrated.body.actor?.id, 'owner');

    const bad = await json(base, '/api/login', {
      method: 'POST',
      headers: { origin: base },
      body: JSON.stringify({ username: 'owner', password: 'nope-nope-nope' }),
    });
    assert.equal(bad.status, 401);

    const login = await json(base, '/api/login', {
      method: 'POST',
      headers: { origin: base },
      body: JSON.stringify({ username: 'owner', password: 'owner-password-1' }),
    });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assert.equal(login.body.user.id, 'owner');
    assert.equal(login.body.user.role, 'admin');
    assert.ok(login.body.csrf);
    const cookie = cookieFrom(login.headers);
    const csrf = String(login.body.csrf);

    const session = await json(base, '/api/session', { cookie });
    assert.equal(session.status, 200);
    assert.equal(session.body.user.id, 'owner');

    const noCsrf = await json(base, '/api/v1/operations/user.invite', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        email: 'alex@example.com',
        username: 'alex',
        role: 'submitter',
        idempotencyKey: 'u1-invite-1',
      }),
    });
    assert.equal(noCsrf.status, 403);

    const invite = await json(base, '/api/v1/operations/user.invite', {
      method: 'POST',
      cookie,
      csrf,
      body: JSON.stringify({
        email: 'alex@example.com',
        username: 'alex',
        role: 'submitter',
        idempotencyKey: 'u1-invite-1',
      }),
    });
    assert.equal(invite.status, 200, JSON.stringify(invite.body));
    const acceptToken = invite.body.result?.token || invite.body.token;
    assert.ok(acceptToken);
    assert.match(invite.body.result?.acceptUrl || invite.body.acceptUrl || '', /accept/);

    const accepted = await json(base, '/api/invitations/accept', {
      method: 'POST',
      headers: { origin: base },
      body: JSON.stringify({ token: acceptToken, password: 'submitter-password-1' }),
    });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.user.role, 'submitter');
    const submitterCookie = cookieFrom(accepted.headers);
    const submitterCsrf = String(accepted.body.csrf);

    const reuse = await json(base, '/api/invitations/accept', {
      method: 'POST',
      headers: { origin: base },
      body: JSON.stringify({ token: acceptToken, password: 'submitter-password-1' }),
    });
    assert.equal(reuse.status, 400);

    for (const action of ['document.list', 'report.list', 'bank.list', 'mail.list', 'evidence.list']) {
      const payload =
        action === 'document.list'
          ? { schema: 'JournalEntry' }
          : action === 'report.list'
            ? {}
            : action === 'bank.list'
              ? {}
              : {};
      const denied = await json(base, `/api/v1/operations/${action}`, {
        method: 'POST',
        cookie: submitterCookie,
        csrf: submitterCsrf,
        body: JSON.stringify(payload),
      });
      assert.equal(denied.status, 403, action);
    }

    const me = await json(base, '/api/v1/operations/me.get', {
      method: 'POST',
      cookie: submitterCookie,
      csrf: submitterCsrf,
      body: '{}',
    });
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(me.body.result?.id || me.body.id, 'alex');

    const minted = await json(base, '/api/v1/operations/me.tokens.create', {
      method: 'POST',
      cookie: submitterCookie,
      csrf: submitterCsrf,
      body: JSON.stringify({ label: 'phone', idempotencyKey: 'u1-alex-token' }),
    });
    assert.equal(minted.status, 200, JSON.stringify(minted.body));
    const agentToken = minted.body.result?.token || minted.body.token;
    assert.ok(agentToken);
    const agentOk = await json(base, '/api/v1/operations/me.get', {
      method: 'POST',
      headers: { authorization: `Bearer ${agentToken}` },
      body: '{}',
    });
    assert.equal(agentOk.status, 200);
    const agentDenied = await json(base, '/api/v1/operations/document.list', {
      method: 'POST',
      headers: { authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ schema: 'JournalEntry' }),
    });
    assert.equal(agentDenied.status, 403);

    const above = await json(base, '/api/v1/operations/me.tokens.create', {
      method: 'POST',
      cookie: submitterCookie,
      csrf: submitterCsrf,
      body: JSON.stringify({
        label: 'admin-token',
        role: 'admin',
        idempotencyKey: 'u1-alex-admin',
      }),
    });
    assert.equal(above.status, 403);

    await engine.call(admin, 'user.disable', {
      id: 'alex',
      idempotencyKey: 'u1-disable-alex',
    });
    const deadCookie = await json(base, '/api/v1/operations/me.get', {
      method: 'POST',
      cookie: submitterCookie,
      csrf: submitterCsrf,
      body: '{}',
    });
    assert.equal(deadCookie.status, 401);
    const deadBearer = await json(base, '/api/v1/operations/me.get', {
      method: 'POST',
      headers: { authorization: `Bearer ${agentToken}` },
      body: '{}',
    });
    assert.equal(deadBearer.status, 401);

    await assert.rejects(
      () =>
        engine.call(admin, 'user.disable', {
          id: 'owner',
          idempotencyKey: 'u1-disable-owner',
        }),
      /last admin/i,
    );
  } finally {
    await closeServer(server);
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('expired invitation cannot be accepted', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-u1-exp-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', { ...setup, idempotencyKey: 'u1-exp-setup' });
    const invited = (await engine.call(admin, 'user.invite', {
      email: 'late@example.com',
      username: 'late',
      role: 'submitter',
      expiresAt: '2020-01-01T00:00:00.000Z',
      idempotencyKey: 'u1-exp-invite',
    })) as { result: { token: string } };
    await assert.rejects(
      () => engine.acceptInvitation(invited.result.token, 'late-password-1'),
      /invalid or expired/i,
    );
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
