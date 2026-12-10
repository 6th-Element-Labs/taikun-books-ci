import { imapMailbox } from './imap';
import { sharedInboxFromEnv, type SharedInbox } from './shared-inbox';

export type MailCursor = { epoch: string; uid: string };
export type MailboxMessage = { id: string; raw: Buffer; epoch?: string; oversized?: boolean };

export type MailboxPort = {
  configured: boolean;
  mailAddress?: string;
  imapUser?: string;
  fetchUnseen(folder?: string): Promise<MailboxMessage[]>;
  fetchSince?(cursor?: MailCursor): Promise<{ epoch: string; messages: MailboxMessage[] }>;
  sourceKey?: string;
  sharedInbox?: SharedInbox;
  acknowledge?(messages: Array<{ id: string; epoch?: string }>): Promise<void>;
  restoreUnseen?(id: string): Promise<void>;
};

export const disabledMailbox: MailboxPort = {
  configured: false,
  async fetchUnseen() {
    return [];
  },
  async restoreUnseen() {},
};

export function mailboxFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): MailboxPort {
  const user = env.BOOKS_IMAP_USER?.trim();
  const password = env.BOOKS_IMAP_PASSWORD;
  const address = env.BOOKS_MAIL_ADDRESS?.trim();
  if (address && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address))
    throw new Error('BOOKS_MAIL_ADDRESS must contain a valid forwarding address.');
  if (!user || !password) return { ...disabledMailbox, mailAddress: address };
  if (env.BOOKS_REQUIRE_MAIL_ADDRESS === '1' && !address)
    throw new Error('Set BOOKS_MAIL_ADDRESS to the dedicated customer inbox before enabling receipt email.');
  const port = env.BOOKS_IMAP_PORT ? Number(env.BOOKS_IMAP_PORT) : 993;
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('BOOKS_IMAP_PORT must contain a valid TLS port.');
  const mailbox = imapMailbox({
    host: env.BOOKS_IMAP_HOST?.trim() || 'imap.gmail.com',
    port,
    user,
    password,
    folder: env.BOOKS_IMAP_FOLDER?.trim() || 'Books',
    mailAddress: address || 'books@taikunai.com',
  });
  return { ...mailbox, sharedInbox: sharedInboxFromEnv(env) };
}

