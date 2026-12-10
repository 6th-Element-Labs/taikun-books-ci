import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import path from 'node:path';
import type { passwordResetSenderFromEnv } from './smtp';

async function localOperation(
  origin: string,
  port: number,
  token: string,
  action: string,
  payload: object,
): Promise<unknown> {
  const body = Buffer.from(JSON.stringify(payload));
  return await new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1',
      port,
      path: '/api/v1/operations/' + action,
      method: 'POST',
      headers: {
        Host: new URL(origin).host,
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Content-Length': body.length,
      },
      timeout: 10000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error('Books could not create the first-owner invitation (HTTP ' + res.statusCode + ').'));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('Books returned an invalid invitation response.'));
        }
      });
    });
    req.once('timeout', () => req.destroy(new Error('The loopback Books service timed out.')));
    req.once('error', reject);
    req.end(body);
  });
}

export async function firstOwnerInvite(
  dataDir: string,
  port: number,
  origin: string,
  value: string | undefined,
  mailer: ReturnType<typeof passwordResetSenderFromEnv>,
) {
  const email = value?.trim().toLowerCase();
  if (!email || email.length > 200 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email))
    throw new Error('Enter the first owner’s work email address.');
  const domains = (process.env.BOOKS_LOGIN_DOMAINS || '').split(',').map((domain) => domain.trim().toLowerCase()).filter(Boolean);
  if (domains.length && !domains.includes(email.split('@')[1]))
    throw new Error('The owner’s email domain is outside the Books sign-in policy.');
  if (domains.length && !mailer)
    throw new Error('Configure password reset email before inviting the owner to a domain-restricted instance.');
  const token = (await readFile(path.join(dataDir, 'owner.token'), 'utf8')).trim();
  const { users } = await localOperation(origin, port, token, 'user.list', {}) as {
    users: Array<{ id: string; role: string; email: string; lastLogin: string }>;
  };
  if (users.some((user) => user.role === 'admin' && (user.id !== 'owner' || user.email || user.lastLogin)))
    throw new Error('This instance already has a named administrator. Invite additional users in Books.');
  const { result } = await localOperation(origin, port, token, 'user.invite', {
    email,
    username: 'first-owner',
    role: 'admin',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    idempotencyKey: 'first-owner:' + randomUUID(),
  }) as { result: { acceptUrl?: string } };
  if (!result.acceptUrl?.startsWith('/#accept/')) throw new Error('Books did not return a first-owner invitation.');
  // Only the host operator can read this one-time link.
  console.log(new URL(result.acceptUrl, origin).href);
}
