import Database from 'better-sqlite3';
import lockfile from 'proper-lockfile';
import { createReadStream } from 'node:fs';
import {
  access,
  copyFile,
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const SERVICE_SCHEMA_VERSION = JSON.parse(
  readFileSync(new URL('./service-schema-version.json', import.meta.url), 'utf8'),
).version;

export function hashFile(file) {
  return new Promise((resolve, reject) => {
    const digest = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('data', (chunk) => digest.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(digest.digest('hex')));
  });
}

async function removeSidecars(destination) {
  for (const suffix of ['-wal', '-shm'])
    await unlink(destination + suffix).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export function inspectBook(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const integrity = db.pragma('integrity_check', { simple: true });
    const receipt = db
      .prepare("SELECT name FROM sqlite_schema WHERE name='TBReceipt'")
      .get();
    if (!receipt) throw new Error('Not a Taikun Books backup');
    const version = db
      .prepare('SELECT MAX(version) AS version FROM TBMigration')
      .get();
    const settings = db
      .prepare(
        "SELECT value AS companyName FROM SingleValue WHERE parent='AccountingSettings' AND fieldname='companyName' LIMIT 1",
      )
      .get();
    const hasIdentity = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'TBBookIdentity'").get();
    const companyId = hasIdentity
      ? db.prepare("SELECT companyId FROM TBBookIdentity WHERE name = 'company'").get()?.companyId
      : 'taikun';
    if (!companyId) throw new Error('Backup company identity is missing');
    return {
      integrity,
      companyId,
      companyName: String(settings?.companyName ?? ''),
      schemaVersion: Number(version?.version ?? 0),
    };
  } finally {
    db.close();
  }
}

function assertRestorable(identity, manifest) {
  if (identity.integrity !== 'ok')
    throw new Error('Backup failed integrity validation');
  if (!identity.companyName)
    throw new Error('Backup company identity is missing');
  if (identity.schemaVersion > SERVICE_SCHEMA_VERSION)
    throw new Error(
      `Backup uses unsupported service schema version ${identity.schemaVersion}`,
    );
  if (manifest.companyId !== identity.companyId || manifest.companyName !== identity.companyName)
    throw new Error('Backup company identity does not match its manifest');
  if (manifest.schemaVersion !== identity.schemaVersion)
    throw new Error('Backup schema version does not match its manifest');
}

export async function backupBook(dataDir) {
  const root = path.resolve(dataDir);
  const source = path.join(root, 'taikun.sqlite');
  const backupDir = path.join(root, 'backups');
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  const filename =
    'taikun-' + new Date().toISOString().replace(/[:.]/g, '-') + '.sqlite';
  const destination = path.join(backupDir, filename);
  const db = new Database(source, { readonly: true, fileMustExist: true });
  try {
    await db.backup(destination);
  } finally {
    db.close();
  }
  const identity = inspectBook(destination);
  if (identity.integrity !== 'ok')
    throw new Error('Backup failed SQLite integrity validation');
  const sha256 = await hashFile(destination);
  const manifest = {
    filename,
    sha256,
    bytes: (await stat(destination)).size,
    created: new Date().toISOString(),
    companyId: identity.companyId,
    companyName: identity.companyName,
    schemaVersion: identity.schemaVersion,
  };
  await writeFile(
    destination + '.json',
    JSON.stringify(manifest, null, 2) + '\n',
    { mode: 0o600 },
  );
  return { destination, manifest };
}

export async function restoreBook(dataDir, backup) {
  const manifest = JSON.parse(await readFile(backup + '.json', 'utf8'));
  if ((await hashFile(backup)) !== manifest.sha256)
    throw new Error('Backup hash does not match its manifest');
  const identity = inspectBook(backup);
  assertRestorable(identity, manifest);
  const destination = path.join(path.resolve(dataDir), 'taikun.sqlite');
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  if (!(await exists(destination))) {
    await removeSidecars(destination);
    const staged = destination + '.restore';
    await copyFile(backup, staged);
    await rename(staged, destination);
    await removeSidecars(destination);
    return;
  }
  let release;
  try {
    release = await lockfile.lock(destination, {
      realpath: true,
      retries: 0,
      stale: 30000,
    });
  } catch (error) {
    if (error && error.code === 'ELOCKED')
      throw new Error('Restore refused because an active owner lock is present');
    throw error;
  }
  try {
    const current = inspectBook(destination);
    if (current.companyName !== identity.companyName || current.companyId !== identity.companyId)
      throw new Error('Backup company identity does not match the destination book');
    const previous = new Database(destination, { fileMustExist: true });
    try {
      await previous.backup(destination + '.before-restore');
      previous.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      previous.close();
    }
    await removeSidecars(destination);
    const staged = destination + '.restore';
    await copyFile(backup, staged);
    await rename(staged, destination);
    await removeSidecars(destination);
  } finally {
    await release();
  }
}
