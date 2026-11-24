// Bundles one service (run from its folder) into a single file: dist/index.js.
// The runtime image then needs no node_modules and no package manager (D-040).
import { build } from 'esbuild';
import { cp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = process.cwd();
const outdir = path.join(cwd, 'dist');
const migrations = fileURLToPath(new URL('../packages/db/migrations/', import.meta.url));

await rm(outdir, { recursive: true, force: true });

await build({
  entryPoints: [path.join(cwd, 'src/index.ts')],
  outfile: path.join(outdir, 'index.js'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  sourcemap: true,
  legalComments: 'none',
  // Optional native add-ons that the libraries only try to load; never needed here.
  external: ['pg-native'],
  // Some bundled CommonJS dependencies call require() or read __dirname.
  banner: {
    js: [
      "import { createRequire as __replyoCreateRequire } from 'node:module';",
      "import { fileURLToPath as __replyoFileURLToPath } from 'node:url';",
      "import { dirname as __replyoDirname } from 'node:path';",
      'const require = __replyoCreateRequire(import.meta.url);',
      'const __filename = __replyoFileURLToPath(import.meta.url);',
      'const __dirname = __replyoDirname(__filename);',
    ].join('\n'),
  },
  logLevel: 'warning',
});

// Every service checks the schema version it needs; migrate also applies these files.
// Copying them in makes dist/ the whole service.
await cp(migrations, path.join(outdir, 'migrations'), { recursive: true });

console.log(`built ${path.relative(process.cwd(), path.join(outdir, 'index.js'))}`);
