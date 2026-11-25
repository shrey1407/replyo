#!/usr/bin/env node
// Bots and their content in the local stack, until the dashboard (D-055):
//
//   pnpm replyo bots
//   pnpm replyo content:file demo-store ./price-list.pdf
//   pnpm replyo content:text demo-clinic ./about.md [--title "About us"]
//   pnpm replyo content:url demo-store https://example.com
//   pnpm replyo content:faq demo-store --question "Do you ship abroad?" --answer "Not yet."
//   pnpm replyo content:list demo-store
//   pnpm replyo bot:set demo-clinic --type qa --contact "Call 98xxxxxx10"
//
// Replyo's operators (Phase 6, D-109), as the operator role, every use written down:
//
//   pnpm replyo admin:accounts --as <you> [--state active|suspended|closing]
//   pnpm replyo admin:usage --as <you> --account <id> [--month 2026-11]
//   pnpm replyo admin:suspend --as <you> --account <id> --reason "<why>"
//   pnpm replyo admin:unsuspend --as <you> --account <id> --reason "<why>"
//   pnpm replyo admin:two-step-off --as <you> --email <address> --reason "<how you checked>"
//   pnpm replyo admin:wa-rate --as <you> --category utility --inr <₹> --from <date> --source "…"
//
// Each command runs once in a throwaway `migrate` container (apps/migrate/src/manage.ts lists
// them all). A file is piped in on stdin, so the container never sees your disk. After pulling
// new code, rebuild it first: docker compose build migrate
import { spawn } from 'node:child_process';
import { existsSync, openSync, statSync } from 'node:fs';
import path from 'node:path';

const [command, ...args] = process.argv.slice(2);
if (!command || command === 'help' || command === '--help') {
  process.stderr.write(
    'usage: pnpm replyo <bots | bot:create | bot:set | content:list | content:text |\n' +
      '                    content:file | content:url | content:faq | content:resync |\n' +
      '                    content:remove | keys | keys:create | keys:revoke |\n' +
      '                    identity:rotate | web:origins | web:on | web:off |\n' +
      '                    admin:accounts | admin:usage | admin:suspend |\n' +
      '                    admin:unsuspend | admin:two-step-off | admin:wa-rates |\n' +
      '                    admin:wa-rate> …\n' +
      'Examples: see the top of scripts/replyo.mjs, or the README.\n',
  );
  process.exit(command ? 0 : 2);
}

// pnpm runs scripts from the repository root; paths are relative to where you typed them.
const here = process.env.INIT_CWD ?? process.cwd();
let stdin = process.stdin.isTTY ? 'ignore' : 'inherit';
let forwarded = args;

// Phase 5: CSVs of orders and products go in on stdin the same way (no file name needed).
if (command === 'orders:import' || command === 'products:import') {
  const [handle, file, ...options] = args;
  if (file && !file.startsWith('--')) {
    const full = path.resolve(here, file);
    if (!existsSync(full) || !statSync(full).isFile()) {
      process.stderr.write(`No such file: ${file}\n`);
      process.exit(2);
    }
    stdin = openSync(full, 'r');
    forwarded = [handle, ...options];
  }
}

if (command === 'content:file' || command === 'content:text') {
  // <handle> <path> [options]: the file goes in on stdin, named after itself.
  const [handle, file, ...options] = args;
  if (file && !file.startsWith('--')) {
    const full = path.resolve(here, file);
    if (!existsSync(full) || !statSync(full).isFile()) {
      process.stderr.write(`No such file: ${file}\n`);
      process.exit(2);
    }
    stdin = openSync(full, 'r');
    const name = path.basename(full);
    forwarded =
      command === 'content:file'
        ? [handle, '--name', name, ...options]
        : [
            handle,
            ...(options.includes('--title') ? [] : ['--title', name.replace(/\.[^.]+$/, '')]),
            ...options,
          ];
  }
}

const child = spawn(
  'docker',
  [
    'compose',
    'run',
    '--rm',
    '-T',
    '-e',
    'LOG_LEVEL=warn',
    // Shopify credentials, by name only: docker takes the values from this environment
    // (scripts/connect-shopify.sh sets them), so they never appear in a command line.
    ...(command === 'orders:connect'
      ? ['SHOPIFY_ACCESS_TOKEN', 'SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET'].flatMap((name) =>
          process.env[name] ? ['-e', name] : [],
        )
      : []),
    'migrate',
    '--enable-source-maps',
    'dist/index.js',
    command,
    ...forwarded,
  ],
  { stdio: [stdin, 'inherit', 'inherit'] },
);
child.on('error', (err) => {
  process.stderr.write(`Could not run docker: ${err.message}\n`);
  process.exit(1);
});
child.on('exit', (code) => process.exit(code ?? 1));
