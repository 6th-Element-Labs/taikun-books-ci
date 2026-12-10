import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './contracts';
import type { ReceiptModel } from './engine/extract-receipt';

type StoredKey = { version: string; key: string };
type KeyStatus = { mode: 'managed' | 'external' | 'disabled'; configured: boolean; version: string };
export type ManagedAi = Awaited<ReturnType<typeof openManagedAi>>;

export async function openManagedAi(dataDir: string, companyId: string, env = process.env) {
  const secret = env.BOOKS_AI_SECRET_KEY;
  if (!secret) return undefined;

  const base = env.BOOKS_LLM_BASE_URL?.replace(/\/$/, '');
  const gatewayKey = env.BOOKS_LLM_API_KEY;
  const model = env.BOOKS_LLM_MODEL || 'books-receipt';
  if (!/^[0-9a-f]{64}$/.test(secret) || !base || !gatewayKey)
    throw new Error('Managed AI requires a Books encryption key and private LiteLLM configuration.');
  const storageKey = Buffer.from(secret, 'hex');
  const filename = path.join(dataDir, 'ai-provider.json');
  let current: StoredKey = { version: 'initial', key: '' };
  let writing = false;

  try {
    const envelope = JSON.parse(await readFile(filename, 'utf8'));
    const cipher = createDecipheriv('aes-256-gcm', storageKey, Buffer.from(envelope.iv, 'base64'));
    cipher.setAAD(Buffer.from('books-ai:' + companyId));
    cipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    current = JSON.parse(Buffer.concat([
      cipher.update(Buffer.from(envelope.data, 'base64')), cipher.final(),
    ]).toString('utf8'));
    if (typeof current.key !== 'string' || typeof current.version !== 'string')
      throw new Error('Invalid key file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error('Books could not open the saved AI key with this instance’s encryption key.');
  }

  const status = (): KeyStatus => ({ mode: 'managed', configured: Boolean(current.key), version: current.version });
  const receiptModel = (): ReceiptModel | null =>
    current.key ? { base, key: gatewayKey, model, providerKey: current.key, gateway: 'litellm' } : null;

  async function probe(providerKey: string) {
    let response: Response;
    try {
      response = await fetch(base + '/chat/completions', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: { Authorization: 'Bearer ' + gatewayKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          api_key: providerKey,
          temperature: 0,
          reasoning_effort: 'none',
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: 'Return the JSON object {"booksProbe":"ok"}.' }],
        }),
      });
    } catch {
      throw new AppError(502, 'ai_unavailable', 'Books could not reach LiteLLM. Try again or contact your administrator.');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403)
        throw new AppError(422, 'ai_key_rejected', 'OpenAI rejected the key or model access.');
      if (response.status === 429)
        throw new AppError(422, 'ai_quota', 'OpenAI reported a limit. Check the project quota and billing.');
      throw new AppError(502, 'ai_unavailable', 'LiteLLM could not complete the test. Check your OpenAI project and try again.');
    }
    try {
      const result = await response.json() as { choices: Array<{message: {content: string}}> };
      if (JSON.parse(result.choices[0].message.content).booksProbe === 'ok') return;
    } catch {
      // Never return upstream response text or credentials to the browser.
    }
    throw new AppError(502, 'ai_unavailable', 'The provider returned an unexpected test result.');
  }

  async function update(version: string, key: string) {
    if (writing || version !== current.version)
      throw new AppError(409, 'ai_settings_changed', 'The AI settings changed. Refresh and try again.');
    writing = true;
    const scratch = filename + '.' + randomUUID();
    try {
      if (key) await probe(key);
      const next = { version: randomUUID(), key };
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', storageKey, iv);
      cipher.setAAD(Buffer.from('books-ai:' + companyId));
      const data = Buffer.concat([cipher.update(JSON.stringify(next)), cipher.final()]);
      await writeFile(scratch, JSON.stringify({
        iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'),
      }), { mode: 0o600, flag: 'wx' });
      await rename(scratch, filename);
      current = next;
      return status();
    } finally {
      writing = false;
      await rm(scratch, { force: true }).catch(() => undefined);
    }
  }

  return {
    status,
    receiptModel,
    async connect(version: string, key: unknown) {
      if (typeof key !== 'string' || key.length < 19 || key.length > 515 || !/^sk-[A-Za-z0-9_-]+$/.test(key))
        throw new AppError(422, 'invalid_ai_key', 'Enter an OpenAI project API key.');
      return update(version, key);
    },
    disconnect: async (version: string) => update(version, ''),
    async check() {
      if (!current.key) throw new AppError(409, 'ai_disconnected', 'Connect an OpenAI project key first.');
      await probe(current.key);
      return status();
    },
  };
}

export function aiStatusFromEnv(env = process.env): KeyStatus {
  const configured = Boolean(env.BOOKS_LLM_API_KEY && env.BOOKS_LLM_BASE_URL);
  return { mode: configured ? 'external' : 'disabled', configured, version: '' };
}
