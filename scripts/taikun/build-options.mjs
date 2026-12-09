import path from 'node:path';
const root = process.cwd();
export const headless = {
  name: 'headless-boundary',
  setup(b) {
    b.onResolve({ filter: /(?:^|\/)(ui|interactive|printTemplates)$/ }, (args) => {
      const resolved = args.path.startsWith('src/')
        ? path.join(root, args.path)
        : path.resolve(args.resolveDir, args.path);
      if (
        ['ui', 'interactive', 'printTemplates'].some(
          (n) => resolved === path.join(root, 'src/utils', n),
        )
      )
        return { path: path.join(root, 'server/engine/desktop.ts') };
    });
    b.onResolve({ filter: /engine\.cjs$/ }, (args) => ({
      path: args.path,
      external: true,
    }));
  },
};
export const options = {
  tsconfig: 'tsconfig.json',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  packages: 'external',
  sourcemap: true,
  plugins: [headless],
  logLevel: 'warning',
};
