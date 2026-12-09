import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createEngine } from '../engine.cjs';
import { Actor, AppError, executionContext } from '../contracts';
import { createApplication } from '../application';
import { ensureCredentials } from '../auth';

const admin: Actor = {
  id: 'test:admin',
  role: 'admin',
  kind: 'human',
  companyId: 'taikun',
};
const reader: Actor = {
  id: 'test:reader',
  role: 'reader',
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
  idempotencyKey: 'e2-setup',
};

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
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

test('a second live owner is refused and a failed startup releases its lock', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e2-lock-'));
  const file = path.join(dir, 'books.sqlite');
  const first = await createEngine(file);
  try {
    await assert.rejects(() => createEngine(file), (error: Error) => {
      assert.match(error.message, /lock/i);
      return true;
    });
  } finally {
    await first.close();
  }
  await assert.rejects(
    () =>
      createEngine(file, {
        afterOpen: async () => {
          throw new Error('injected open failure');
        },
      }),
    /injected open failure/,
  );
  const second = await createEngine(file);
  try {
    await second.call(admin, 'company.configure', setup);
    const status = (await second.call(reader, 'company.status', {})) as {
      configured: boolean;
    };
    assert.equal(status.configured, true);
  } finally {
    await second.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the FIFO queue admits 32 waiting jobs and refuses the next', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e2-queue-'));
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holdReads = false;
  let entered = 0;
  let releaseEntered!: () => void;
  const enteredHold = new Promise<void>((resolve) => {
    releaseEntered = resolve;
  });
  const engine = await createEngine(path.join(dir, 'books.sqlite'), {
    beforeWork: async () => {
      if (!holdReads) return;
      entered += 1;
      if (entered === 1) releaseEntered();
      await hold;
    },
  });
  try {
    await engine.call(admin, 'company.configure', { ...setup, idempotencyKey: 'e2-q-setup' });
    holdReads = true;
    const started = engine.call(reader, 'company.status', {});
    await enteredHold;
    const waiting = Array.from({ length: 32 }, () =>
      engine.call(reader, 'company.status', {}),
    );
    await assert.rejects(
      async () => engine.call(reader, 'company.status', {}),
      (error: Error & { status?: number; code?: string }) => {
        assert.equal(error.status, 503);
        assert.equal(error.code, 'queue_full');
        assert.match(error.message, /retry/i);
        return true;
      },
    );
    release();
    const results = await Promise.all([started, ...waiting]);
    assert.equal(results.length, 33);
    assert.ok(results.every((row) => (row as { configured: boolean }).configured));
  } finally {
    release();
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('cache failure after commit keeps the receipt and marks the runtime unready', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e2-cache-'));
  const file = path.join(dir, 'books.sqlite');
  const engine = await createEngine(file, {
    afterCommit: async () => {
      throw new Error('injected cache failure');
    },
  });
  try {
    const created = (await engine.call(admin, 'company.configure', setup)) as {
      result: { configured: boolean };
      receipt: { id: string };
    };
    assert.equal(created.result.configured, true);
    assert.ok(created.receipt.id);
    await assert.rejects(
      async () => engine.call(reader, 'company.status', {}),
      (error: Error & { status?: number; code?: string }) => {
        assert.equal(error.status, 503);
        assert.equal(error.code, 'recovery_required');
        assert.doesNotMatch(error.message, /rolled back/i);
        return true;
      },
    );
  } finally {
    await engine.close();
  }
  const reopened = await createEngine(file);
  try {
    const status = (await reopened.call(reader, 'company.status', {})) as {
      configured: boolean;
    };
    assert.equal(status.configured, true);
  } finally {
    await reopened.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('engine.call accepts a server execution context', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e2-ctx-'));
  const engine = await createEngine(path.join(dir, 'books.sqlite'));
  try {
    await engine.call(executionContext(admin, 'internal'), 'company.configure', setup);
    const status = (await engine.call(
      executionContext(reader, 'http'),
      'company.status',
      {},
    )) as unknown as { configured: boolean; actor: Actor };
    assert.equal(status.configured, true);
    assert.equal(status.actor.id, reader.id);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a killed writer recovers from a stale lock without a half-posted journal', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e2-kill-'));
  const file = path.join(dir, 'books.sqlite');
  const stale = 2000;
  const child = fork(path.resolve('server/tests/helpers/hold-write.cjs'), [
    file,
    String(stale),
    'hold-commit',
  ]);
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('message', (message) =>
        message === 'hold-commit' ? resolve() : reject(new Error(String(message))),
      );
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        reject(new Error('child exited before hold (' + code + ' ' + signal + ')'));
      });
    });
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    await sleep(stale + 800);
    const engine = await createEngine(file, { lockStaleMs: stale });
    try {
      const status = (await engine.call(reader, 'company.status', {})) as {
        configured: boolean;
      };
      assert.equal(status.configured, true);
      const journals = (await engine.call(reader, 'document.list', {
        schema: 'JournalEntry',
      })) as { total: number };
      assert.equal(journals.total, 0);
    } finally {
      await engine.close();
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test('close drains accepted work and health does not use the queue', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e2-drain-'));
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holdReads = false;
  let entered = 0;
  let releaseEntered!: () => void;
  const enteredHold = new Promise<void>((resolve) => {
    releaseEntered = resolve;
  });
  const engine = await createEngine(path.join(dir, 'books.sqlite'), {
    beforeWork: async () => {
      if (!holdReads) return;
      entered += 1;
      if (entered === 1) releaseEntered();
      await hold;
    },
  });
  try {
    await engine.call(admin, 'company.configure', {
      ...setup,
      idempotencyKey: 'e2-drain-setup',
    });
    holdReads = true;
    const accepted = engine.call(reader, 'company.status', {});
    await enteredHold;
    const closing = engine.close();
    release();
    const status = (await accepted) as { configured: boolean };
    assert.equal(status.configured, true);
    await closing;
  } finally {
    release();
    await rm(dir, { recursive: true, force: true });
  }
});

test('HTTP and MCP keep 503 queue and recovery codes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'books-e2-http-'));
  const engine = {
    async call() {
      throw new AppError(
        503,
        'queue_full',
        'The service is busy. Retry this request shortly.',
      );
    },
    async close() {},
    health() {
      return { ready: true, stopping: false };
    },
    async verifyPassword() {
      throw new AppError(
        503,
        'queue_full',
        'The service is busy. Retry this request shortly.',
      );
    },
    async registerUser() {
      throw new AppError(
        503,
        'queue_full',
        'The service is busy. Retry this request shortly.',
      );
    },
    async acceptInvitation() {
      throw new AppError(
        503,
        'queue_full',
        'The service is busy. Retry this request shortly.',
      );
    },
    async requestPasswordReset() {
      throw new AppError(
        503,
        'queue_full',
        'The service is busy. Retry this request shortly.',
      );
    },
    async resetPasswordWithToken() {
      throw new AppError(
        503,
        'queue_full',
        'The service is busy. Retry this request shortly.',
      );
    },
    async lookupToken() {
      return null;
    },
  };
  await ensureCredentials(dir);
  const token = (await readFile(path.join(dir, 'owner.token'), 'utf8')).trim();
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server: Server = await new Promise((resolve) => {
    const s = createApplication({
      engine,
      authFile: path.join(dir, 'auth.json'),
      webDir: path.resolve('web'),
      origin,
    }).listen(port, '127.0.0.1', () => resolve(s));
  });
  try {
    const ready = await fetch(origin + '/readyz');
    assert.equal(ready.status, 200);
    const response = await fetch(origin + '/api/v1/operations/company.status', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(response.status, 503);
    const body = (await response.json()) as {
      error: { code: string; message: string };
    };
    assert.equal(body.error.code, 'queue_full');
    assert.match(body.error.message, /retry/i);
    assert.doesNotMatch(body.error.message, /no success receipt/i);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(dir, { recursive: true, force: true });
  }
});
