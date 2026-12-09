import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, mkdir, open, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { z } from 'zod';
import { Actor, AppError, Role } from './contracts';

const principal = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9:._-]{1,100}$/),
    role: z.enum(['submitter', 'reader', 'bookkeeper', 'admin']),
    kind: z.enum(['human', 'agent']),
    companyId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
    credentialId: z.string().uuid().optional(),
    created: z.string().optional(),
    expiresAt: z.string().optional(),
    revokedAt: z.string().optional(),
  })
  .strict();
const configuration = z.object({ principals: z.array(principal).min(1) }).strict();
type Principal = z.infer<typeof principal>;
type Registry = z.infer<typeof configuration>;
export type CredentialOptions = { expiresAt?: string; companyId?: string };
export type ResolvedCredential = { actor: Actor; tokenHash: string };
export type TokenDirectory = (
  tokenHash: string,
) => Promise<Actor | 'disabled' | 'revoked' | null>;
const SESSION_MS = 12 * 60 * 60 * 1000;
const REMEMBER_MS = 30 * 24 * 60 * 60 * 1000;

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

async function withRegistryLock<T>(dataDir: string, work: () => Promise<T>): Promise<T> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dataDir, 'auth.lock');
  const handle = await open(lockPath, 'a', 0o600);
  await handle.close();
  const release = await lockfile.lock(lockPath, {
    realpath: true,
    retries: { retries: 40, minTimeout: 25, maxTimeout: 200 },
    stale: 30000,
  });
  try {
    return await work();
  } finally {
    await release();
  }
}

function toActor(record: Principal): Actor {
  return {
    id: record.id,
    role: record.role,
    kind: record.kind,
    companyId: record.companyId,
  };
}

function registryUnavailable(error: unknown): never {
  if (error instanceof AppError) throw error;
  throw new AppError(
    503,
    'recovery_required',
    'Authentication registry is invalid. Restore it before opening the books.',
  );
}

async function readRegistry(file: string): Promise<Registry> {
  try {
    return configuration.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    registryUnavailable(error);
  }
}

async function writeRegistry(file: string, cfg: Registry) {
  const temp = file + '.' + randomBytes(6).toString('hex');
  await writeFile(temp, JSON.stringify(cfg, null, 2) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  await rename(temp, file);
}

export function credentialTokenPath(dataDir: string, id: string) {
  return path.join(dataDir, `${id.replace(/-/g, '--').replace(/:/g, '-.')}.token`);
}

export async function addCredential(
  dataDir: string,
  id: string,
  role: Role,
  kind: 'human' | 'agent',
  options: CredentialOptions = {},
) {
  return withRegistryLock(dataDir, async () => {
    const token = randomBytes(32).toString('base64url');
    const entry = principal.parse({
      id,
      role,
      kind,
      companyId: options.companyId || 'taikun',
      tokenHash: digest(token),
      credentialId: randomUUID(),
      created: new Date().toISOString(),
      ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
    });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const file = path.join(dataDir, 'auth.json');
    let cfg: { principals: Principal[] } = { principals: [] };
    try {
      cfg = configuration.parse(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (cfg.principals.some((item) => item.companyId !== entry.companyId))
      throw new Error('Authentication registry belongs to another Books company');
    if (cfg.principals.some((item) => item.id === id))
      throw new Error('A credential already exists for this identity');
    const tokenPath = credentialTokenPath(dataDir, id);
    try {
      const existing = await stat(tokenPath);
      if (existing.isFile()) await unlink(tokenPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await writeFile(tokenPath, token + '\n', { mode: 0o600, flag: 'wx' });
    cfg.principals.push(entry);
    try {
      await writeRegistry(file, configuration.parse(cfg));
    } catch (error) {
      await unlink(tokenPath).catch(() => undefined);
      throw error;
    }
    return tokenPath;
  });
}

export async function revokeCredential(dataDir: string, id: string) {
  return withRegistryLock(dataDir, async () => {
    const file = path.join(dataDir, 'auth.json');
    const cfg = await readRegistry(file);
    const record = cfg.principals.find((item) => item.id === id);
    if (!record)
      throw new AppError(404, 'not_found', 'No credential exists for this identity');
    if (!record.revokedAt) record.revokedAt = new Date().toISOString();
    await writeRegistry(file, cfg);
  });
}

export async function ensureCredentials(dataDir: string, companyId = 'taikun') {
  try {
    const cfg = configuration.parse(
      JSON.parse(await readFile(path.join(dataDir, 'auth.json'), 'utf8')),
    );
    if (cfg.principals.some((record) => record.companyId !== companyId))
      throw new Error('Authentication registry belongs to another Books company');
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    await stat(path.join(dataDir, 'taikun.sqlite'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return addCredential(dataDir, 'owner', 'admin', 'human', { companyId });
    throw error;
  }
  throw new AppError(
    503,
    'recovery_required',
    'Authentication registry is missing. Restore it before opening the books.',
  );
}

function isExpired(record: Principal) {
  if (!record.expiresAt) return false;
  const when = Date.parse(record.expiresAt);
  return Number.isNaN(when) || when <= Date.now();
}

export class Authentication {
  private sessions = new Map<
    string,
    { tokenHash: string; expires: number; csrf: string }
  >();
  private directory?: TokenDirectory;
  constructor(private file: string, private companyId = 'taikun') {}
  setDirectory(directory: TokenDirectory) {
    this.directory = directory;
  }
  private sessionId(header: string | undefined) {
    return header
      ?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('books_session='))
      ?.slice(14);
  }
  private async byHash(tokenHash: string): Promise<Actor> {
    const found = this.directory ? await this.directory(tokenHash) : null;
    if (found === 'disabled' || found === 'revoked')
      throw new AppError(401, 'unauthorized', 'Sign in to continue');
    try {
      const cfg = await readRegistry(this.file);
      const record = cfg.principals.find((item) => item.tokenHash === tokenHash);
      if (record && (record.revokedAt || isExpired(record)))
        throw new AppError(401, 'unauthorized', 'Sign in with an active access key');
      if (record && record.companyId !== this.companyId)
        throw new AppError(401, 'unauthorized', 'Sign in with an access key for this company');
      if (record) return toActor(record);
    } catch (error) {
      if (error instanceof AppError && error.code === 'unauthorized') throw error;
      if (found?.companyId === this.companyId) return found;
      if (error instanceof AppError) throw error;
      registryUnavailable(error);
    }
    if (found?.companyId === this.companyId) return found;
    throw new AppError(401, 'unauthorized', 'Sign in with an active access key');
  }
  async assertActive(tokenHash: string | undefined): Promise<Actor> {
    if (!tokenHash)
      throw new AppError(401, 'unauthorized', 'Sign in with an active access key');
    return this.byHash(tokenHash);
  }
  async resolveBearer(header: string | undefined): Promise<ResolvedCredential> {
    if (!header?.startsWith('Bearer ') || header.length > 200)
      throw new AppError(401, 'unauthorized', 'A bearer access key is required');
    const tokenHash = digest(header.slice(7));
    return { actor: await this.byHash(tokenHash), tokenHash };
  }
  async bearer(header: string | undefined): Promise<Actor> {
    return (await this.resolveBearer(header)).actor;
  }
  startSession(actor: Actor, tokenHash: string, remember = false) {
    const session = randomBytes(32).toString('base64url');
    const csrf = randomBytes(32).toString('base64url');
    const maxAge = remember ? REMEMBER_MS : SESSION_MS;
    for (const [key, value] of this.sessions)
      if (value.expires < Date.now()) this.sessions.delete(key);
    if (this.sessions.size >= 1000)
      throw new AppError(429, 'session_limit', 'Too many active sessions');
    this.sessions.set(digest(session), {
      tokenHash,
      csrf,
      expires: Date.now() + maxAge,
    });
    return { session, actor, csrf, maxAge };
  }
  async login(token: string) {
    const tokenHash = digest(token);
    const actor = await this.byHash(tokenHash);
    return this.startSession(actor, tokenHash);
  }
  async resolveCookie(header: string | undefined): Promise<ResolvedCredential & { csrf: string }> {
    const session = this.sessionId(header);
    const record = session ? this.sessions.get(digest(session)) : undefined;
    if (!record || record.expires < Date.now())
      throw new AppError(401, 'unauthorized', 'Sign in to continue');
    return {
      actor: await this.byHash(record.tokenHash),
      tokenHash: record.tokenHash,
      csrf: record.csrf,
    };
  }
  async cookie(header: string | undefined): Promise<Actor> {
    return (await this.resolveCookie(header)).actor;
  }
  assertCsrf(header: string | undefined, csrf: string | undefined) {
    const session = this.sessionId(header);
    const record = session ? this.sessions.get(digest(session)) : undefined;
    if (!record || !csrf || record.csrf !== csrf)
      throw new AppError(
        403,
        'csrf',
        'This request is missing a valid security token',
      );
  }
  logout(header: string | undefined) {
    const session = this.sessionId(header);
    if (session) this.sessions.delete(digest(session));
  }
  invalidateUser(actorId: string) {
    const tokenHash = `session:${actorId}`;
    for (const [key, value] of this.sessions)
      if (value.tokenHash === tokenHash || value.tokenHash.startsWith(tokenHash + ':')) this.sessions.delete(key);
  }
}
