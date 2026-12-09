import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
const source = '6th-Element-Labs/taikun-books',
  target = '6th-Element-Labs/taikun-books-ci';
const run = (bin, args, options = {}) =>
  execFileSync(bin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim();
const sha = run('git', ['rev-parse', 'HEAD']);
const tree = run('git', ['rev-parse', 'HEAD^{tree}']);
if (run('git', ['status', '--porcelain', '--untracked-files=normal']))
  throw new Error('Commit the reviewed source before exporting CI');
execFileSync('npm', ['audit', '--omit=dev', '--audit-level=high'], { stdio: 'inherit' });
const paths = run('git', ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n');
const forbidden = paths.filter((p) =>
  /(^|\/)(\.data|\.env|\.mcp\.json|credentials|secrets|node_modules|output|outputs|evidence)(\/|$)|\.(sqlite3?|db|books|pem|key|token|eml)$/i.test(
    p,
  ),
);
if (forbidden.length)
  throw new Error('Private runtime paths in source: ' + forbidden.join(', '));
const secret =
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:ghp_|github_pat_|sk-proj-)[A-Za-z0-9_]{20,}/;
for (const file of paths) {
  const blob = execFileSync('git', ['show', `${sha}:${file}`], {
    maxBuffer: 32 * 1024 * 1024,
  });
  if (blob.includes(0)) continue;
  if (secret.test(blob.toString('utf8')))
    throw new Error('Credential pattern in ' + file);
}
const temp = await mkdtemp(path.join(os.tmpdir(), 'books-ci-'));
const archive = path.join(temp, 'source.tar');
run('git', ['archive', '--output', archive, sha]);
const exportDir = path.join(temp, 'source');
run('mkdir', ['-p', exportDir]);
run('tar', ['-xf', archive, '-C', exportDir]);
run('git', ['init', '-q', '-b', 'snapshot'], { cwd: exportDir });
await writeFile(path.join(exportDir, '.books-source-sha'), sha + '\n');
await writeFile(path.join(exportDir, '.books-source-tree'), tree + '\n');
run('git', ['add', '-A'], { cwd: exportDir });
run('git', ['add', '--force', '.books-source-sha', '.books-source-tree'], {
  cwd: exportDir,
});
run(
  'git',
  [
    '-c',
    'user.name=Taikun CI',
    '-c',
    'user.email=ci@taikunai.com',
    'commit',
    '-qm',
    'Verify canonical source ' + sha,
  ],
  { cwd: exportDir },
);
const ref = 'ci/' + sha;
if (process.argv.includes('--prepare')) {
  console.log(JSON.stringify({ sha, tree, ref, exportDir }));
  process.exit(0);
}
// Source snapshots are intentionally public, following the Pulse CI topology.
run('git', ['push', 'origin', 'HEAD']);
run('git', ['push', `https://github.com/${target}.git`, `HEAD:refs/heads/${ref}`], {
  cwd: exportDir,
});
run('gh', [
  'workflow',
  'run',
  'verify.yml',
  '--repo',
  target,
  '--ref',
  'main',
  '-f',
  `source_ref=${ref}`,
  '-f',
  `source_sha=${sha}`,
  '-f',
  `source_tree=${tree}`,
]);
console.log(
  JSON.stringify({
    sha,
    tree,
    ref,
    repository: target,
    next: `gh run list --repo ${target} --workflow verify.yml`,
    statusContext: 'taikun-books-ci/gate',
  }),
);
