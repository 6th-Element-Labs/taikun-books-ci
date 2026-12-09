import { imapMailbox } from './imap';

export type MailCursor = { epoch: string; uid: string };
export type MailboxMessage = { id: string; raw: Buffer; epoch?: string; oversized?: boolean };

export type MailboxPort = {
  configured: boolean;
  mailAddress?: string;
  imapUser?: string;
  fetchUnseen(folder?: string): Promise<MailboxMessage[]>;
  fetchSince?(cursor?: MailCursor): Promise<{ epoch: string; messages: MailboxMessage[] }>;
  sourceKey?: string;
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
  if (!user || !password) return disabledMailbox;
  return imapMailbox({
    host: env.BOOKS_IMAP_HOST?.trim() || 'imap.gmail.com',
    user,
    password,
    folder: env.BOOKS_IMAP_FOLDER?.trim() || 'Books',
    mailAddress: env.BOOKS_MAIL_ADDRESS?.trim() || 'books@taikunai.com',
  });
}

