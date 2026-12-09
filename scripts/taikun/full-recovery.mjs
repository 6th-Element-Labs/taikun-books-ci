import Database from 'better-sqlite3';
import { copyFile, chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { backupBook, hashFile, inspectBook, restoreBook, SERVICE_SCHEMA_VERSION } from './recovery.mjs';
import { deploymentId, ensureInstance } from './instance.mjs';

const digest = /^[a-f0-9]{64}$/;
const revisionPattern = /^[a-f0-9]{40}$/;
const registryKeys = ['id', 'role', 'kind', 'companyId', 'tokenHash', 'credentialId', 'created', 'expiresAt', 'revokedAt'];

async function inspectIdentity(file, instanceId) {
  const registry = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(registry.principals) || !registry.principals.length ||
      Object.keys(registry).some((key) => key !== 'principals') ||
      registry.principals.some((item) => !digest.test(item.tokenHash) || (instanceId && item.companyId !== instanceId) ||
        Object.keys(item).some((key) => !registryKeys.includes(key))))
    throw new Error('Recovery needs a valid hash-only authentication registry');
}

function evidenceFrom(database) {
  const db = new Database(database, { readonly: true, fileMustExist: true });
  try {
    const evidence = db.prepare('SELECT DISTINCT sha256, bytes FROM TBEvidence ORDER BY sha256').all();
    if (evidence.some((item) => !digest.test(item.sha256) || !Number.isSafeInteger(item.bytes) || item.bytes < 0))
      throw new Error('Evidence inventory is invalid');
    return evidence;
  } finally {
    db.close();
  }
}

async function fileRecord(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Expected a regular recovery file');
  return { bytes: stat.size, sha256: await hashFile(file) };
}

async function copyPrivate(source, dest) {
  const stat = await lstat(source);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Expected a regular recovery file');
  await copyFile(source, dest);
  await chmod(dest, 0o600);
}

function verifyManifestHeader(manifest, instanceId) {
  if (manifest.format !== 1 || deploymentId(manifest.instanceId) !== instanceId ||
      !revisionPattern.test(manifest.revision) || !manifest.files ||
      !Number.isSafeInteger(manifest.schemaVersion) || manifest.schemaVersion > SERVICE_SCHEMA_VERSION)
    throw new Error('Recovery manifest is incompatible with this Books instance');
}

export async function verifyFullBundle(bundle, instanceId = deploymentId()) {
  const manifest = JSON.parse(await readFile(path.join(bundle, 'manifest.json'), 'utf8'));
  verifyManifestHeader(manifest, instanceId);
  const database = path.join(bundle, 'taikun.sqlite');
  const expectedEntries = ['taikun.sqlite', 'taikun.sqlite.json', 'auth.json', 'instance.json'];
  for (const name of expectedEntries) {
    const expected = manifest.files[name];
    const observed = await fileRecord(path.join(bundle, name));
    if (expected?.bytes !== observed.bytes || expected.sha256 !== observed.sha256)
      throw new Error('Recovery file failed its manifest check: ' + name);
  }
  const evidenceDir = path.join(bundle, 'evidence');
  const dirStat = await lstat(evidenceDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink())
    throw new Error('Recovery evidence directory is invalid');
  const evidence = evidenceFrom(database);
  for (const entry of evidence) {
    const name = 'evidence/' + entry.sha256;
    expectedEntries.push(name);
    const expected = manifest.files[name];
    const observed = await fileRecord(path.join(bundle, name));
    if (expected?.bytes !== entry.bytes || expected.sha256 !== entry.sha256 ||
        observed.bytes !== entry.bytes || observed.sha256 !== entry.sha256)
      throw new Error('Recovery evidence failed its manifest check');
  }
  if (Object.keys(manifest.files).length !== expectedEntries.length)
    throw new Error('Recovery manifest includes unexpected entries');
  const book = inspectBook(database);
  if (book.integrity !== 'ok' || (manifest.companyId && (manifest.companyId !== book.companyId || manifest.companyId !== instanceId)) ||
      book.schemaVersion !== manifest.schemaVersion || book.companyName !== manifest.companyName)
    throw new Error('Recovery database identity or integrity check failed');
  await inspectIdentity(path.join(bundle, 'auth.json'), manifest.companyId ? instanceId : undefined);
  const identity = JSON.parse(await readFile(path.join(bundle, 'instance.json'), 'utf8'));
  if (identity.instanceId !== instanceId) throw new Error('Recovery instance record does not match');
  return manifest;
}

export async function backupFullBook(dataDir, { instanceId = deploymentId(), revision, outputDir } = {}) {
  if (!revisionPattern.test(revision || ''))
    throw new Error('Set BOOKS_REVISION to the exact deployed release SHA');
  const root = path.resolve(dataDir);
  await ensureInstance(root, instanceId);
  const target = outputDir ? path.resolve(outputDir) : path.join(root, 'recovery');
  await mkdir(target, { mode: 0o700, recursive: true });
  const staged = await mkdtemp(path.join(target, '.building-'));
  try {
    const { destination, manifest: ledger } = await backupBook(root);
    const db = path.join(staged, 'taikun.sqlite');
    const files = {};
    await copyPrivate(destination, db);
    await copyPrivate(destination + '.json', db + '.json');
    await copyPrivate(path.join(root, 'auth.json'), path.join(staged, 'auth.json'));
    await copyPrivate(path.join(root, 'instance.json'), path.join(staged, 'instance.json'));
    await mkdir(path.join(staged, 'evidence'), { mode: 0o700 });
    for (const name of ['taikun.sqlite', 'taikun.sqlite.json', 'auth.json', 'instance.json'])
      files[name] = await fileRecord(path.join(staged, name));
    for (const { sha256 } of evidenceFrom(db)) {
      const name = 'evidence/' + sha256;
      await copyPrivate(path.join(root, name), path.join(staged, name));
      files[name] = await fileRecord(path.join(staged, name));
    }
    const manifest = {
      format: 1, instanceId, revision, created: new Date().toISOString(),
      companyName: ledger.companyName, schemaVersion: ledger.schemaVersion, companyId: ledger.companyId, files,
    };
    await writeFile(path.join(staged, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    await verifyFullBundle(staged, instanceId);
    const bundle = path.join(target, `${instanceId}-${manifest.created.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`);
    await rename(staged, bundle);
    return { bundle, manifest };
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

export async function restoreFullBook(bundle, dataDir, { instanceId = deploymentId() } = {}) {
  const source = path.resolve(bundle);
  const destination = path.resolve(dataDir);
  const manifest = await verifyFullBundle(source, instanceId);
  const parent = path.dirname(destination);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const reservation = await lstat(destination).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (reservation) throw new Error('Full restore requires a new data directory');
  const staged = await mkdtemp(path.join(parent, '.books-restore-'));
  try {
    await restoreBook(staged, path.join(source, 'taikun.sqlite'));
    await chmod(path.join(staged, 'taikun.sqlite'), 0o600);
    for (const name of ['auth.json', 'instance.json'])
      await copyPrivate(path.join(source, name), path.join(staged, name));
    await mkdir(path.join(staged, 'evidence'), { mode: 0o700 });
    for (const name of Object.keys(manifest.files).filter((file) => file.startsWith('evidence/')))
      await copyPrivate(path.join(source, name), path.join(staged, name));
    await ensureInstance(staged, instanceId);
    await mkdir(destination, { mode: 0o700 });
    try {
      await rename(staged, destination);
    } catch (error) {
      await rmdir(destination).catch(() => {});
      throw error;
    }
    return manifest;
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}
