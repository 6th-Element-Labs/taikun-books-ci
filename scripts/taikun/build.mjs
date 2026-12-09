import { build } from 'esbuild';
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { options } from './build-options.mjs';
await mkdir('dist/tests', { recursive: true });
await build({
  ...options,
  entryPoints: ['server/engine/bridge.ts'],
  outfile: 'dist/engine.cjs',
  metafile: true,
}).then(async (result) => {
  const forbidden = Object.keys(result.metafile.inputs).filter(
    (p) =>
      p.endsWith('.vue') ||
      p.startsWith('main/') ||
      (p.startsWith('src/components/') && !p.endsWith('types.ts')),
  );
  if (forbidden.length)
    throw new Error(`Desktop dependency in headless engine: ${forbidden.join(', ')}`);
});
for (const file of ['main', 'application']) {
  try {
    await build({
      ...options,
      entryPoints: [`server/${file}.ts`],
      outfile: `dist/${file === 'main' ? 'server' : file}.cjs`,
    });
  } catch (error) {
    throw error;
  }
}
await build({
  ...options,
  entryPoints: ['server/engine/planning-formula.ts'],
  outfile: 'dist/planning-formula.cjs',
});
await build({
  entryPoints: { editor: 'web/univer-editor.ts' },
  outdir: 'dist/planning-sheet',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'external',
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: { '.woff': 'file', '.woff2': 'file', '.ttf': 'file', '.svg': 'file' },
});
await Promise.all([
  copyFile('node_modules/@univerjs/presets/LICENSE', 'dist/planning-sheet/UNIVER-LICENSE.txt'),
  copyFile('node_modules/react/LICENSE', 'dist/planning-sheet/REACT-LICENSE.txt'),
  copyFile('node_modules/react-dom/LICENSE', 'dist/planning-sheet/REACT-DOM-LICENSE.txt'),
]);
for (const file of await readdir('server/tests').catch(() => [])) {
  if (file.endsWith('.test.ts'))
    await build({
      ...options,
      entryPoints: [`server/tests/${file}`],
      outfile: `dist/tests/${file.replace('.ts', '.cjs')}`,
    });
}
