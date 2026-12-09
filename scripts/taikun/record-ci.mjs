import { execFileSync } from 'node:child_process';
const run = (bin, args) => execFileSync(bin, args, { encoding: 'utf8' }).trim();
const source = '6th-Element-Labs/taikun-books',
  target = '6th-Element-Labs/taikun-books-ci';
const sha = run('git', ['rev-parse', 'HEAD']);
const id = process.argv[2];
if (!/^\d+$/.test(id || '')) throw new Error('Pass the completed public CI run ID');
const result = JSON.parse(
  run('gh', [
    'run',
    'view',
    id,
    '--repo',
    target,
    '--json',
    'status,conclusion,url,displayTitle,event,workflowName',
  ]),
);
if (
  result.status !== 'completed' ||
  result.conclusion !== 'success' ||
  result.displayTitle !== `Books ${sha}` ||
  result.event !== 'workflow_dispatch' ||
  result.workflowName !== 'Verify exact Books SHA'
)
  throw new Error('Run is not successful proof of this canonical SHA');
run('gh', [
  'api',
  `repos/${source}/statuses/${sha}`,
  '-f',
  'state=success',
  '-f',
  'context=taikun-books-ci/gate',
  '-f',
  `target_url=${result.url}`,
  '-f',
  'description=Exact source tree passed public CI',
]);
run('git', ['push', `https://github.com/${target}.git`, `--delete`, `ci/${sha}`]);
console.log(`Verified ${sha}: ${result.url}`);
