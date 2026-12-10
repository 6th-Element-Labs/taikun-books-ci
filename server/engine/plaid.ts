import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AppError } from '../contracts';

const configuration = z.object({
  clientId: z.string().min(1),
  secret: z.string().min(1),
  accessToken: z.string().startsWith('access-production-'),
  itemId: z.string().min(1),
  accountId: z.string().min(1),
  bankAccount: z.string().min(1),
  startDate: z.iso.date(),
  label: z.string().min(1).max(120),
}).strict();

const transaction = z.object({
  transaction_id: z.string().min(1),
  account_id: z.string().min(1),
  date: z.iso.date(),
  amount: z.number(),
  pending: z.boolean(),
  iso_currency_code: z.string().nullable(),
  name: z.string(),
  merchant_name: z.string().nullable().optional(),
});

const pageSchema = z.object({
  added: z.array(transaction),
  modified: z.array(transaction),
  removed: z.array(z.object({ transaction_id: z.string().min(1) })),
  next_cursor: z.string().min(1),
  has_more: z.boolean(),
});

export type BankFeedTransaction = z.infer<typeof transaction>;
export type BankFeedBatch = {
  transactions: BankFeedTransaction[];
  removed: string[];
  cursor: string;
};
export type BankFeed = {
  key: string;
  accountId: string;
  bankAccount: string;
  startDate: string;
  label: string;
  pull(cursor?: string): Promise<BankFeedBatch>;
};

class PlaidPageChanged extends Error {}

const unavailable = () => new AppError(502, 'bank_provider_unavailable', 'Plaid could not complete the sync. Try again later.');

export async function bankFeedFromCredential(): Promise<BankFeed | undefined> {
  const file = process.env.BOOKS_PLAID_FILE ||
    (process.env.CREDENTIALS_DIRECTORY && path.join(process.env.CREDENTIALS_DIRECTORY, 'books-plaid.json'));
  if (!file) return undefined;

  let config: z.infer<typeof configuration>;
  try {
    config = configuration.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !process.env.BOOKS_PLAID_FILE)
      return undefined;
    throw new Error('Books could not read its Plaid credential.');
  }

  async function collect(cursor: string | undefined, signal: AbortSignal): Promise<BankFeedBatch> {
    const transactions: BankFeedTransaction[] = [];
    const removed: string[] = [];
    const seen = new Set([cursor]);
    for (let page = 0; page < 100; page += 1) {
      const response = await fetch('https://production.plaid.com/transactions/sync', {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: config.clientId,
          secret: config.secret,
          access_token: config.accessToken,
          cursor,
          count: 500,
        }),
        signal,
      }).catch(() => { throw unavailable(); });
      const body: unknown = await response.json().catch(() => { throw unavailable(); });
      if (!response.ok) {
        const code = (body as { error_code?: string } | null)?.error_code;
        if (code === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION') throw new PlaidPageChanged();
        if (code === 'ITEM_LOGIN_REQUIRED' || code === 'ITEM_NOT_FOUND' || code === 'INVALID_ACCESS_TOKEN')
          throw new AppError(409, 'bank_reconnect_required', 'SVB Go needs to be reconnected in Plaid.');
        throw unavailable();
      }
      const parsed = pageSchema.safeParse(body);
      if (!parsed.success) throw unavailable();
      const changes = parsed.data;
      transactions.push(...changes.added, ...changes.modified);
      removed.push(...changes.removed.map(({ transaction_id }) => transaction_id));
      cursor = changes.next_cursor;
      if (!changes.has_more) return { transactions, removed, cursor };
      if (seen.has(cursor)) throw unavailable();
      seen.add(cursor);
    }
    throw unavailable();
  }

  return {
    key: createHash('sha256').update(JSON.stringify(['plaid', config.itemId, config.accountId, config.bankAccount])).digest('hex'),
    accountId: config.accountId,
    bankAccount: config.bankAccount,
    startDate: config.startDate,
    label: config.label,
    async pull(cursor) {
      const signal = AbortSignal.timeout(20_000);
      try {
        return await collect(cursor, signal);
      } catch (error) {
        if (!(error instanceof PlaidPageChanged)) throw error;
      }
      return collect(cursor, signal).catch((error) => {
        if (error instanceof PlaidPageChanged) throw unavailable();
        throw error;
      });
    },
  };
}
