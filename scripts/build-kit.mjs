// Builds one developer-kit package (run from its folder): ESM JavaScript in dist/ with esbuild,
// and type declarations with tsc. React and @replyo/client stay imports (the app brings them).
// @replyo/react gets "use client" on top, so Next.js renders it in the browser (EC-R06).
import { execFileSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

const cwd = process.cwd();
const pkg = JSON.parse(await readFile(path.join(cwd, 'package.json'), 'utf8'));
const outdir = path.join(cwd, 'dist');
await rm(outdir, { recursive: true, force: true });

const entries = Object.values(pkg.exports).map((target) =>
  path.join(cwd, target.default.replace('./dist/', 'src/').replace(/\.js$/, '.ts')),
);
const isReact = pkg.name === '@replyo/react';

await build({
  entryPoints: entries,
  outdir,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2020',
  jsx: 'automatic',
  external: ['react', 'react-dom', 'react/jsx-runtime', '@replyo/client'],
  legalComments: 'none',
  logLevel: 'warning',
});

// esbuild keeps the entry file's "use client" and drops the other modules' copies, which is
// what Next.js needs: one directive at the top of the bundle.
if (isReact) {
  const out = await readFile(path.join(outdir, 'index.js'), 'utf8');
  if (!out.startsWith('"use client";'))
    throw new Error('dist/index.js must start with "use client"');
}
execFileSync(path.join(cwd, '../../node_modules/.bin/tsc'), ['-p', 'tsconfig.build.json'], {
  stdio: 'inherit',
});
console.log(`built ${pkg.name}@${pkg.version}`);
