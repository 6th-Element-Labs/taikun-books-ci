import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { inspectReleaseTree } from './preflight-release.mjs';
import { hashFile } from './recovery.mjs';
const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
if (git(['status', '--porcelain']))
  throw new Error('Package only clean committed source');
const sha = git(['rev-parse', 'HEAD']);
execFileSync(process.execPath, ['scripts/taikun/build.mjs'], { stdio: 'inherit' });
const root = await mkdtemp(path.join(os.tmpdir(), 'books-release-'));
await mkdir(path.join(root, 'dist'), { recursive: true });
for (const entry of await readdir('dist', { withFileTypes: true })) {
  if (entry.name === 'tests' || entry.name.endsWith('.map')) continue;
  await cp(path.join('dist', entry.name), path.join(root, 'dist', entry.name), {
    recursive: true,
  });
}
for (const entry of ['web', 'package.json', 'package-lock.json', 'LICENSE', 'deploy'])
  await cp(entry, path.join(root, entry), { recursive: true });
await mkdir(path.join(root, 'scripts/taikun'), { recursive: true });
for (const file of [
  'backup.mjs',
  'restore.mjs',
  'recovery.mjs',
  'full-recovery.mjs',
  'backup-full.mjs',
  'restore-full.mjs',
  'instance.mjs',
  'preflight-release.mjs',
  'service-schema-version.json',
])
  await cp('scripts/taikun/' + file, path.join(root, 'scripts/taikun', file));
await writeFile(
  path.join(root, 'release.json'),
  JSON.stringify(
    {
      sourceSha: sha,
      sourceTree: git(['rev-parse', 'HEAD^{tree}']),
      node: '22.23.2',
      builtAt: new Date().toISOString(),
    },
    null,
    2,
  ) + '\n',
);
await inspectReleaseTree(root);
await mkdir('.evidence', { recursive: true });
const archive = path.resolve('.evidence', `taikun-books-${sha}.tar.gz`);
execFileSync('tar', ['-czf', archive, '-C', root, '.']);
const digest = await hashFile(archive);
await writeFile(archive + '.sha256', digest + '  ' + path.basename(archive) + '\n');
console.log(JSON.stringify({ sha, archive, sha256: digest }));
