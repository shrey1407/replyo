// The bundle-size budget (Phase 3): what a visitor downloads must stay small. Run after
// `pnpm build` and `pnpm build:kit`; CI fails when a file grows past its budget.
//   bubble.js  the loader every website embeds: under 10 KB raw (ARCHITECTURE §18.10)
//   frame.js   the bubble's chat (Preact + the kit), link.js the link page
//   the kit    @replyo/client and @replyo/react, minified and gzipped, without React
// `--kit` checks the kit alone, after `pnpm build:kit`: what the release workflow publishes.
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { transform } from 'esbuild';

const KB = 1024;
const kitOnly = process.argv.includes('--kit');
const budgets = [
  { file: 'apps/web-chat/dist/bubble.js', raw: 10 * KB, gzip: 4 * KB },
  { file: 'apps/web-chat/dist/frame.js', gzip: 25 * KB },
  { file: 'apps/web-chat/dist/link.js', gzip: 25 * KB },
  { file: 'packages/client/dist/index.js', gzip: 8 * KB, minify: true, kit: true },
  { file: 'packages/react/dist/index.js', gzip: 12 * KB, minify: true, kit: true },
].filter((budget) => !kitOnly || budget.kit);

let failed = false;
const rows = [];
for (const budget of budgets) {
  let code;
  try {
    code = await readFile(budget.file, 'utf8');
  } catch {
    const build = kitOnly ? 'pnpm build:kit' : 'pnpm build && pnpm build:kit';
    console.error(`missing ${budget.file}: build first (${build})`);
    process.exit(1);
  }
  if (budget.minify) code = (await transform(code, { minify: true, format: 'esm' })).code;
  const raw = Buffer.byteLength(code);
  const gzip = gzipSync(code, { level: 9 }).length;
  const over = (budget.raw && raw > budget.raw) || gzip > budget.gzip;
  failed ||= over;
  rows.push(
    `${over ? 'OVER' : 'ok  '}  ${budget.file.padEnd(32)} ${(raw / KB).toFixed(1).padStart(6)} KB` +
      `  ${(gzip / KB).toFixed(1).padStart(5)} KB gzip  (budget ${budget.raw ? `${budget.raw / KB} KB raw, ` : ''}${budget.gzip / KB} KB gzip)`,
  );
}
console.log(rows.join('\n'));
if (failed) {
  console.error('\nA bundle is over its budget: make it smaller, or raise the budget on purpose.');
  process.exit(1);
}
