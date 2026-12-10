import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import lockfile from 'proper-lockfile';
import { createEngine } from '../engine.cjs';
import { Actor } from '../contracts';
import { createApplication } from '../application';
import {
  addCredential,
  Authentication,
  credentialTokenPath,
  ensureCredentials,
  revokeCredential,
} from '../auth';

const admin: Actor = {
  id: 'test:admin',
  role: 'admin',
  kind: 'human',
  companyId: 'taikun',
};
const setup = {
  companyName: 'Test Company',
  fullname: 'Test Admin',
  email: 'test@example.com',
  bankName: 'Test Bank',
  fiscalYearStart: '2026-01-01',
  fiscalYearEnd: '2026-12-31',
  idempotencyKey: 'e5-setup',
};
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Registry = {
  principals: Array<{
    id: string;
    role: string;
    kind: string;
    companyId: string;
    tokenHash: string;
    credentialId?: string;
    created?: string;
    expiresAt?: string;
    revokedAt?: string;
  }>;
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

async function closeServer(server: Server) {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

async function readRegistry(dir: string): Promise<Registry> {
  return JSON.parse(await readFile(path.join(dir, 'auth.json'), 'utf8')) as Registry;
}

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

async function listen(
  engine: Parameters<typeof createApplication>[0]['engine'],
  authFile: string,
) {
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

test('legacy owner credentials still authenticate without new metadata', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e5-legacy-'));
  try {
    const token = 'legacy-owner-token-value';
    await writeFile(
      path.join(dir, 'auth.json'),
      JSON.stringify({
        principals: [
          {
            id: 'owner',
            role: 'admin',
            kind: 'human',
            companyId: 'taikun',
            tokenHash: digest(token),
          },
        ],
      }) + '\n',
      { mode: 0o600 },
    );
    const auth = new Authentication(path.join(dir, 'auth.json'));
    const actor = await auth.bearer('Bearer ' + token);
    assert.deepEqual(actor, {
      id: 'owner',
      role: 'admin',
      kind: 'human',
      companyId: 'taikun',
    });
    const { session } = await auth.login(token);
    const cookieActor = await auth.cookie('books_session=' + session);
    assert.equal(cookieActor.id, 'owner');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('new credentials store compatible metadata and keep hashes private', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e5-meta-'));
  try {
    const tokenPath = await addCredential(dir, 'e5:agent', 'bookkeeper', 'agent');
    const token = (await readFile(tokenPath, 'utf8')).trim();
    const registry = await readRegistry(dir);
    assert.equal(registry.principals.length, 1);
    const record = registry.principals[0];
    assert.equal(record.id, 'e5:agent');
    assert.equal(record.role, 'bookkeeper');
    assert.match(record.credentialId || '', uuid);
    assert.ok(record.created && !Number.isNaN(Date.parse(record.created)));
    assert.equal(record.revokedAt, undefined);
    assert.equal(record.expiresAt, undefined);
    assert.equal(record.tokenHash, digest(token));
    assert.doesNotMatch(JSON.stringify(registry), new RegExp(token));
    const auth = new Authentication(path.join(dir, 'auth.json'));
    const actor = await auth.bearer('Bearer ' + token);
    assert.equal(actor.id, 'e5:agent');
    assert.equal('tokenHash' in actor, false);
    assert.equal('credentialId' in actor, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('distinct principal ids do not share a token file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e5-collide-'));
  try {
    const colonPath = await addCredential(dir, 'foo:bar', 'reader', 'human');
    const hyphenPath = await addCredential(dir, 'foo-bar', 'reader', 'human');
    assert.notEqual(colonPath, hyphenPath);
    const colonToken = (await readFile(colonPath, 'utf8')).trim();
    const hyphenToken = (await readFile(hyphenPath, 'utf8')).trim();
    assert.notEqual(colonToken, hyphenToken);
    const auth = new Authentication(path.join(dir, 'auth.json'));
    assert.equal((await auth.bearer('Bearer ' + colonToken)).id, 'foo:bar');
    assert.equal((await auth.bearer('Bearer ' + hyphenToken)).id, 'foo-bar');
    const registry = await readRegistry(dir);
    assert.equal(registry.principals.map((item) => item.id).sort().join(','), 'foo-bar,foo:bar');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('failed token delivery does not leave an active credential', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e5-orphan-'));
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await mkdir(credentialTokenPath(dir, 'blocked:id'));
    await assert.rejects(
      () => addCredential(dir, 'blocked:id', 'bookkeeper', 'agent'),
      (error: NodeJS.ErrnoException) => {
        assert.ok(error);
        return true;
      },
    );
    let registry: Registry | undefined;
    try {
      registry = await readRegistry(dir);
    } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT');
    }
    const active = registry?.principals.filter(
      (item) => item.id === 'blocked:id' && !item.revokedAt,
    );
    assert.equal(active?.length || 0, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('registry writes wait for a disk lock', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e5-lock-'));
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(dir, 'auth.lock');
    await writeFile(lockPath, '', { mode: 0o600 });
    const release = await lockfile.lock(lockPath, { realpath: true, retries: 0 });
    let finished = false;
    const pending = addCredential(dir, 'locked', 'reader', 'human').then((tokenPath) => {
      finished = true;
      return tokenPath;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(finished, false);
    await release();
    const tokenPath = await pending;
    assert.equal(finished, true);
    const token = (await readFile(tokenPath, 'utf8')).trim();
    const auth = new Authentication(path.join(dir, 'auth.json'));
    assert.equal((await auth.bearer('Bearer ' + token)).id, 'locked');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('concurrent provisioning keeps every issued principal', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e5-race-'));
  try {
    const paths = await Promise.all([
      addCredential(dir, 'race:one', 'bookkeeper', 'agent'),
      addCredential(dir, 'race:two', 'reader', 'human'),
    ]);
    assert.equal(new Set(paths).size, 2);
    const registry = await readRegistry(dir);
    assert.deepEqual(
      registry.principals.map((item) => item.id).sort(),
      ['race:one', 'race:two'],
    );
    const auth = new Authentication(path.join(dir, 'auth.json'));
    for (const tokenPath of paths) {
      const token = (await readFile(tokenPath, 'utf8')).trim();
      await auth.bearer('Bearer ' + token);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('revoked and expired credentials are refused', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e5-revoke-'));
  try {
    const livePath = await addCredential(dir, 'live', 'admin', 'human');
    const deadPath = await addCredential(dir, 'dead', 'bookkeeper', 'agent');
    const live = (await readFile(livePath, 'utf8')).trim();
    const dead = (await readFile(deadPath, 'utf8')).trim();
    await revokeCredential(dir, 'dead');
    const registry = await readRegistry(dir);
    const revoked = registry.principals.find((item) => item.id === 'dead');
    assert.ok(revoked?.revokedAt && !Number.isNaN(Date.parse(revoked.revokedAt)));
    const auth = new Authentication(path.join(dir, 'auth.json'));
    assert.equal((await auth.bearer('Bearer ' + live)).id, 'live');
    await assert.rejects(
      () => auth.bearer('Bearer ' + dead),
      (error: Error & { status?: number; code?: string }) => {
        assert.equal(error.status, 401);
        assert.equal(error.code, 'unauthorized');
        assert.doesNotMatch(error.message, new RegExp(dead));
        return true;
      },
    );
    const expiredPath = await addCredential(dir, 'expired', 'reader', 'human', {
      expiresAt: '2000-01-01T00:00:00.000Z',
    });
    const expired = (await readFile(expiredPath, 'utf8')).trim();
    await assert.rejects(
      () => auth.bearer('Bearer ' + expired),
      (error: Error & { status?: number; code?: string }) => {
        assert.equal(error.status, 401);
        assert.equal(error.code, 'unauthorized');
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('malformed registry fails closed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e5-bad-'));
  try {
    await writeFile(path.join(dir, 'auth.json'), '{not-json', { mode: 0o600 });
    const auth = new Authentication(path.join(dir, 'auth.json'));
    await assert.rejects(
      () => auth.bearer('Bearer anything'),
      (error: Error & { status?: number; code?: string }) => {
        assert.ok(error.status === 401 || error.status === 503);
        assert.ok(error.code === 'unauthorized' || error.code === 'recovery_required');
        assert.doesNotMatch(error.message, /not-json|tokenHash|stack/i);
        return true;
      },
    );
    await writeFile(
      path.join(dir, 'auth.json'),
      JSON.stringify({ principals: [{ id: 'owner' }] }) + '\n',
      { mode: 0o600 },
    );
    await assert.rejects(
      () => auth.bearer('Bearer anything'),
      (error: Error & { status?: number; code?: string }) => {
        assert.ok(error.status === 401 || error.status === 503);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('missing auth beside taikun.sqlite does not create a new owner', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e5-missing-'));
  try {
    await writeFile(path.join(dir, 'taikun.sqlite'), '', { mode: 0o600 });
    await assert.rejects(
      () => ensureCredentials(dir),
      (error: Error & { status?: number; code?: string }) => {
        assert.equal(error.status, 503);
        assert.equal(error.code, 'recovery_required');
        assert.match(error.message, /restore|missing|registry/i);
        return true;
      },
    );
    await assert.rejects(() => readFile(path.join(dir, 'auth.json')));
    await assert.rejects(() => readFile(path.join(dir, 'owner.token')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a queued write is refused after the credential is revoked', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e5-queue-'));
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holdWrites = false;
  let releaseEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    releaseEntered = resolve;
  });
  const engine = await createEngine(path.join(dir, 'books.sqlite'), {
    beforeWork: async () => {
      if (!holdWrites) return;
      releaseEntered();
      await hold;
    },
  });
  try {
    await engine.call(admin, 'company.configure', setup);
    const tokenPath = await addCredential(dir, 'queue:agent', 'bookkeeper', 'agent');
    const token = (await readFile(tokenPath, 'utf8')).trim();
    const { base, server } = await listen(engine, path.join(dir, 'auth.json'));
    try {
      holdWrites = true;
      const pending = fetch(base + '/api/v1/operations/document.create', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          schema: 'Party',
          data: { name: 'Queued Customer', role: 'Customer' },
          idempotencyKey: 'e5-queued-party',
        }),
      });
      await entered;
      await revokeCredential(dir, 'queue:agent');
      release();
      const response = await pending;
      assert.equal(response.status, 401);
      const body = (await response.json()) as {
        error: { code: string; message: string };
      };
      assert.equal(body.error.code, 'unauthorized');
      assert.doesNotMatch(body.error.message, new RegExp(token));
      const parties = (await engine.call(admin, 'document.list', {
        schema: 'Party',
      })) as { total: number };
      assert.equal(parties.total, 0);
    } finally {
      release();
      await closeServer(server);
    }
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a queued read is refused after the credential is revoked', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e5-queue-read-'));
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holdWork = false;
  let releaseEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    releaseEntered = resolve;
  });
  const engine = await createEngine(path.join(dir, 'books.sqlite'), {
    beforeWork: async () => {
      if (!holdWork) return;
      releaseEntered();
      await hold;
    },
  });
  try {
    await engine.call(admin, 'company.configure', setup);
    const tokenPath = await addCredential(dir, 'queue:reader', 'reader', 'human');
    const token = (await readFile(tokenPath, 'utf8')).trim();
    const { base, server } = await listen(engine, path.join(dir, 'auth.json'));
    try {
      holdWork = true;
      const pending = fetch(base + '/api/v1/operations/company.status', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      await entered;
      await revokeCredential(dir, 'queue:reader');
      release();
      const response = await pending;
      assert.equal(response.status, 401);
      const body = (await response.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'unauthorized');
    } finally {
      release();
      await closeServer(server);
    }
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('browser sessions lose authority when the credential is revoked', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e5-session-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const tokenPath = await addCredential(dir, 'browser', 'admin', 'human');
    const token = (await readFile(tokenPath, 'utf8')).trim();
    const { base, server } = await listen(engine, path.join(dir, 'auth.json'));
    try {
      const login = await fetch(base + '/api/v1/session', {
        method: 'POST',
        headers: { Origin: base, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie');
      assert.ok(cookie);
      assert.match(cookie, /HttpOnly/i);
      assert.match(cookie, /SameSite=Strict/i);
      const before = await fetch(base + '/api/v1/operations/company.status', {
        method: 'POST',
        headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(before.status, 200);
      await revokeCredential(dir, 'browser');
      const after = await fetch(base + '/api/v1/operations/company.status', {
        method: 'POST',
        headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(after.status, 401);
      const body = (await after.json()) as { error: { code: string; message: string } };
      assert.equal(body.error.code, 'unauthorized');
      assert.doesNotMatch(body.error.message, new RegExp(token));
    } finally {
      await closeServer(server);
    }
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('audit and attempts do not store access keys', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e5-secrets-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(admin, 'company.configure', setup);
    const tokenPath = await addCredential(dir, 'secret:agent', 'bookkeeper', 'agent');
    const token = (await readFile(tokenPath, 'utf8')).trim();
    const tokenHash = digest(token);
    const { base, server } = await listen(engine, path.join(dir, 'auth.json'));
    try {
      const created = await fetch(base + '/api/v1/operations/document.create', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          schema: 'Party',
          data: { name: 'Secret Check', role: 'Customer' },
          idempotencyKey: 'e5-secret-party',
        }),
      });
      assert.equal(created.status, 200);
      const failed = await fetch(base + '/api/v1/operations/document.create', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ schema: 'Party', idempotencyKey: 'e5-secret-bad' }),
      });
      assert.equal(failed.status, 400);
      const audit = await engine.call(admin, 'audit.list', {});
      const attempts = await engine.call(admin, 'audit.list', { outcome: 'failed' });
      const encoded = JSON.stringify({
        created: await created.json(),
        failed: await failed.json(),
        audit,
        attempts,
      });
      assert.doesNotMatch(encoded, new RegExp(token));
      assert.doesNotMatch(encoded, new RegExp(tokenHash));
      assert.ok(Array.isArray(attempts) && attempts.length > 0);
    } finally {
      await closeServer(server);
    }
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});
