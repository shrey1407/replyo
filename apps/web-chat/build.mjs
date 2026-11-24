// Builds the script-tag bubble and the link pages (D-047, D-068) into dist/:
//   bubble.js  the loader a website embeds (no framework, kept under 10 KB)
//   frame.js   the bubble's iframe page: @replyo/react compiled with Preact, to stay small
//   link.js    the shareable link page, the same way
// The kit comes from source, so this needs no build of the packages first.
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const outdir = here('./dist/');
await rm(outdir, { recursive: true, force: true });

const common = {
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2020', 'safari15'],
  legalComments: 'none',
  logLevel: 'warning',
  define: { 'process.env.NODE_ENV': '"production"' },
};

await build({ ...common, entryPoints: [here('./src/bubble.ts')], outfile: `${outdir}bubble.js` });

await build({
  ...common,
  entryPoints: { frame: here('./src/frame.tsx'), link: here('./src/link.tsx') },
  outdir,
  jsx: 'automatic',
  // The kit's source lives in packages/react, where Preact isn't installed: look here too.
  nodePaths: [here('./node_modules')],
  alias: {
    react: 'preact/compat',
    'react-dom/client': 'preact/compat/client',
    'react-dom': 'preact/compat',
    'react/jsx-runtime': 'preact/jsx-runtime',
    '@replyo/react': here('../../packages/react/src/index.ts'),
    '@replyo/client': here('../../packages/client/src/index.ts'),
  },
});
console.log('built web-chat: bubble.js, frame.js, link.js');
