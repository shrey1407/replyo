// Publishes the developer kit to npm (D-069): @replyo/client first, then @replyo/react.
//
//   node scripts/publish-kit.mjs --dry-run   everything but the upload (run it any time)
//   node scripts/publish-kit.mjs             publish (CI, on a kit-v* tag; or by hand, with 2FA)
//
// pnpm packs each package (turning workspace:^ into the real version), and npm publishes the
// tarball. From GitHub Actions, npm uses trusted publishing (OIDC: no token anywhere) and adds
// provenance, which needs package.json's repository to match this repo: set here from CI.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dryRun = process.argv.includes('--dry-run');
const ci = process.env.GITHUB_ACTIONS === 'true';
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
const PACKAGES = ['packages/client', 'packages/react'];

const [major, minor] = execFileSync('npm', ['--version']).toString().trim().split('.').map(Number);
if (!dryRun && ci && (major < 11 || (major === 11 && minor < 5))) {
  throw new Error('Trusted publishing needs npm 11.5.1 or newer.');
}

const versions = PACKAGES.map(
  (dir) => JSON.parse(readFileSync(`${dir}/package.json`, 'utf8')).version,
);
if (new Set(versions).size !== 1)
  throw new Error(`The kit's versions differ: ${versions.join(', ')}`);
const tag = process.env.GITHUB_REF_NAME;
if (tag?.startsWith('kit-v') && tag !== `kit-v${versions[0]}`) {
  throw new Error(`Tag ${tag} doesn't match the kit's version ${versions[0]}.`);
}

const out = mkdtempSync(path.join(tmpdir(), 'replyo-kit-'));
for (const dir of PACKAGES) {
  if (process.env.GITHUB_REPOSITORY) {
    run(
      'npm',
      [
        'pkg',
        'set',
        'repository.type=git',
        `repository.url=git+https://github.com/${process.env.GITHUB_REPOSITORY}.git`,
        `repository.directory=${dir}`,
      ],
      dir,
    );
  }
  run('pnpm', ['run', 'build'], dir);
  const before = new Set(readdirSync(out));
  run('pnpm', ['pack', '--pack-destination', out], dir);
  const tarball = readdirSync(out).find((file) => !before.has(file));
  run('npm', [
    'publish',
    path.join(out, tarball),
    '--access',
    'public',
    ...(ci && !dryRun ? ['--provenance'] : []),
    ...(dryRun ? ['--dry-run'] : []),
  ]);
}
console.log(
  dryRun ? `Dry run done: ${versions[0]} would be published.` : `Published ${versions[0]}.`,
);
