import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { createEngine } from './engine.cjs';
import { createApplication } from './application';
import { ensureCredentials, addCredential, revokeCredential } from './auth';
import { evidenceRelayId, Role } from './contracts';
import { mailboxFromEnv } from './engine/mailbox';
import { bankFeedFromCredential } from './engine/plaid';
import { passwordResetSenderFromEnv } from './smtp';
import { ensureInstance } from '../scripts/taikun/instance.mjs';
import { openManagedAi } from './managed-ai';
import { extractReceipt } from './engine/extract-receipt';
import { firstOwnerInvite } from './owner-invite';
import { runImportJournalCli } from './journal-import';
async function main() {
  const dataDir = path.resolve(process.env.BOOKS_DATA_DIR || '.data');
  if (process.argv[2] === 'import-journal') {
    await runImportJournalCli(process.argv.slice(3));
    return;
  }
  const companyId = await ensureInstance(dataDir);
  const port = Number(process.env.BOOKS_PORT || 8140);
  const origin = process.env.BOOKS_ORIGIN || `http://127.0.0.1:${port}`;
  const sendPasswordReset = passwordResetSenderFromEnv();
  if (process.argv[2] === 'check-ai') {
    const managedAi = await openManagedAi(dataDir, companyId);
    if (!managedAi) throw new Error('This instance does not use a browser-configured AI key.');
    await managedAi.check();
    console.log('LiteLLM provider check passed.');
    return;
  }
  if (process.argv[2] === 'invite-owner') {
    await firstOwnerInvite(dataDir, port, origin, process.argv[3], sendPasswordReset);
    return;
  }
  if (process.argv[2] === 'user' && process.argv[3] === 'set-password') {
    const username = process.argv[4];
    const password = process.argv[5];
    if (!username || !password)
      throw new Error(
        'Usage: node dist/server.cjs user set-password <username> <password>',
      );
    const engine = await createEngine(path.join(dataDir, 'taikun.sqlite'), { companyId });
    try {
      await engine.call(
        { id: 'owner', role: 'admin', kind: 'human', companyId },
        'user.resetPassword',
        {
          id: username,
          password,
          idempotencyKey: `cli:set-password:${username}:${Date.now()}`,
        },
      );
      console.log(`Password set for ${username}`);
    } finally {
      await engine.close();
    }
    return;
  }
  if (process.argv[2] === 'credential') {
    if (process.argv[3] === 'revoke') {
      const id = process.argv[4];
      if (!id)
        throw new Error('Usage: node dist/server.cjs credential revoke <identity>');
      await revokeCredential(dataDir, id);
      console.log(`Credential revoked for ${id}`);
      return;
    }
    const id = process.argv[3],
      role = process.argv[4] as Role;
    if (!id || !['submitter', 'reader', 'bookkeeper', 'admin'].includes(role))
      throw new Error(
        'Usage: node dist/server.cjs credential <identity> <submitter|reader|bookkeeper|admin>',
      );
    if (id === evidenceRelayId && role !== 'submitter')
      throw new Error('The shared inbox relay must use a submitter credential.');
    const tokenPath = await addCredential(dataDir, id, role, 'agent', { companyId });
    console.log(`Credential saved to ${tokenPath}`);
    return;
  }
  const tokenPath = await ensureCredentials(dataDir, companyId);
  if (tokenPath) console.log(`Owner access key saved to ${tokenPath}`);
  const mailbox = mailboxFromEnv();
  const bankFeed = await bankFeedFromCredential();
  const managedAi = await openManagedAi(dataDir, companyId);
  if (!sendPasswordReset)
    console.error('Password reset email is not configured');
  const engine = await createEngine(path.join(dataDir, 'taikun.sqlite'), {
    companyId,
    mailbox,
    bankFeed,
    bankSyncIntervalMs: 4 * 60 * 60 * 1000,
    ...(managedAi ? {
      aiConfigured: () => managedAi.status().configured,
      extractDocument: (input, log, retry) => extractReceipt(input, log, retry, managedAi.receiptModel()),
    } : {}),
    evidenceDir: path.join(dataDir, 'evidence'),
    pollIntervalMs: mailbox.configured ? 5 * 60 * 1000 : 0,
  });
  const app = createApplication({
    engine,
    companyId,
    authFile: path.join(dataDir, 'auth.json'),
    webDir: path.resolve('web'),
    origin,
    revision: process.env.BOOKS_REVISION,
    readinessEvidence:
      process.env.BOOKS_FLEET_READINESS === '1'
        ? (line) => {
            void appendFile('/var/log/fleet-books/readiness.ndjson', line + '\n', {
              flag: 'a',
              mode: 0o640,
            }).catch(() => console.error('Books readiness evidence write failed'));
          }
        : undefined,
    allowedLoginDomains: process.env.BOOKS_LOGIN_DOMAINS?.split(','),
    allowPublicSignup: process.env.BOOKS_PUBLIC_SIGNUP === '1',
    sendPasswordReset,
    managedAi,
  });
  const server = app.listen(port, process.env.BOOKS_BIND_HOST || '127.0.0.1', () =>
    console.log(`Taikun Books available at ${origin}`),
  );
  server.on('error', async (error) => {
    console.error(error.message);
    await engine.close();
    process.exitCode = 1;
  });
  const stop = () =>
    server.close(() => {
      void engine.close().then(() => process.exit(0));
    });
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
void main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
