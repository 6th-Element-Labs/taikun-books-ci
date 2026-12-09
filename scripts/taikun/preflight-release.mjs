import { readdir, realpath, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

function forbiddenReason(rel, name) {
  if (rel === 'dist/tests' || rel.startsWith('dist/tests/') || rel === 'server/tests')
    return `Release tree contains test ${rel}`;
  if (rel === '.data' || rel.startsWith('.data/'))
    return `Release tree contains data ${rel}`;
  if (name === 'auth.json' || name.endsWith('.token'))
    return `Release tree contains secret file ${rel}`;
  if (name.endsWith('.sqlite')) return `Release tree contains sqlite data ${rel}`;
  return null;
}

export async function inspectReleaseTree(dir) {
  async function visit(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      const reason = forbiddenReason(rel, entry.name);
      if (reason) throw new Error(reason);
      if (entry.isDirectory()) await visit(full);
    }
  }
  await visit(dir);
}

export async function applyReleaseSwitch({ root, releaseDir, start }) {
  const current = path.join(root, 'current');
  const previousFile = path.join(root, 'previous-release');
  const nextLink = path.join(root, 'current.next');
  let previous = null;
  if (existsSync(current)) {
    previous = await realpath(current);
    await writeFile(previousFile, previous + '\n');
  }
  await unlink(nextLink).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  await symlink(path.resolve(releaseDir), nextLink);
  await unlink(current).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  await rename(nextLink, current);
  try {
    await start();
  } catch (error) {
    if (previous) {
      await unlink(current).catch(() => {});
      await symlink(previous, current);
    }
    throw error;
  }
}
