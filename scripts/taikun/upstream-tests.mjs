import { build } from 'esbuild';
import { readdir, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { headless } from './build-options.mjs';
// Compile and run the inherited tests in Node. No Electron runtime or UI runner.
async function files(dir) {
  const result = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...(await files(p)));
    else if (entry.name.endsWith('.spec.ts')) result.push(p);
  }
  return result;
}
const specs = (
  await Promise.all(
    ['fyo', 'backend/database/tests', 'models/baseModels/tests', 'tests'].map(files),
  )
).flat();
await mkdir('dist/upstream-tests', { recursive: true });
let assertions = 0;
for (const [index, file] of specs.entries()) {
  const out = `dist/upstream-tests/test-${index}.cjs`;
  await build({
    entryPoints: [file],
    outfile: out,
    tsconfig: 'tsconfig.json',
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    packages: 'external',
    logLevel: 'silent',
    plugins: [headless],
    define: { __dirname: JSON.stringify(path.resolve(path.dirname(file))) },
  });
  const run = spawnSync(process.execPath, [out], {
    encoding: 'utf8',
    env: { ...process.env, IS_TEST: 'true', TZ: 'UTC' },
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.status !== 0) {
    process.stdout.write(run.stdout || '');
    process.stderr.write(run.stderr || '');
    throw new Error(`Inherited test failed: ${file}`);
  }
  const count = run.stdout.match(/# tests (\d+)/);
  assertions += Number(count?.[1] || 0);
  console.log(`PASS ${file} (${count?.[1] || '?'} assertions)`);
}
console.log(`Inherited tests passed: ${specs.length} files, ${assertions} assertions`);
