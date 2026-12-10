import { AccountingEngine, Actor, ExecutionContext } from './contracts';
import type { BankFeed } from './engine/plaid';
import type { MailboxPort } from './engine/mailbox';
export type EngineOptions = {
  companyId?: string;
  extractDocument?: typeof import('./engine/extract-receipt').extractReceipt;
  lockStaleMs?: number;
  afterOpen?: () => Promise<void> | void;
  beforeWork?: () => Promise<void> | void;
  beforeCommit?: () => Promise<void> | void;
  afterCommit?: () => Promise<void> | void;
  authorize?: (context: ExecutionContext) => Promise<Actor>;
  mailbox?: MailboxPort;
  evidenceDir?: string;
  pollIntervalMs?: number;
  bankFeed?: BankFeed;
  bankSyncIntervalMs?: number;
};
export function createEngine(
  dbPath: string,
  options?: EngineOptions,
): Promise<AccountingEngine>;
