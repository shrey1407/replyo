// Publishes the developer kit to npm (D-069): @replyo/client first, then @replyo/react.
//
//   node scripts/publish-kit.mjs --dry-run         everything but the upload (run it any time)
//   node scripts/publish-kit.mjs                   build, pack and publish (by hand, with 2FA)
//   node scripts/publish-kit.mjs --pack <dir>      build and pack only, into <dir>
//   node scripts/publish-kit.mjs --publish <dir>   publish what --pack made, building nothing
//
// pnpm packs each package (turning workspace:^ into the real version), and npm publishes the
// tarball. From GitHub Actions, npm uses trusted publishing (OIDC: no token anywhere) and adds
// provenance, which needs package.json's repository to match this repo: set here from CI. The
// release workflow runs the two halves in separate jobs, so the job that may publish never
// installs or builds anything.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const option = (name) => {
  const at = process.argv.indexOf(name);
  if (at === -1) return undefined;
  const value = process.argv[at + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} needs a folder`);
  return value;
};
const dryRun = process.argv.includes('--dry-run');
const packTo = option('--pack');
const publishFrom = option('--publish');
const ci = process.env.GITHUB_ACTIONS === 'true';
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
const PACKAGES = ['packages/client', 'packages/react'].map((dir) => {
  const { name, version } = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'));
  // pnpm and npm name a tarball after the package: @replyo/client 0.1.0 → replyo-client-0.1.0.tgz
  return { dir, version, tarball: `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz` };
});

const versions = PACKAGES.map((pkg) => pkg.version);
if (new Set(versions).size !== 1)
  throw new Error(`The kit's versions differ: ${versions.join(', ')}`);
const tag = process.env.GITHUB_REF_NAME;
if (tag?.startsWith('kit-v') && tag !== `kit-v${versions[0]}`) {
  throw new Error(`Tag ${tag} doesn't match the kit's version ${versions[0]}.`);
}

/** Builds and packs each package into `out`. */
function pack(out) {
  mkdirSync(out, { recursive: true });
  for (const { dir, tarball } of PACKAGES) {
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
    rmSync(path.join(out, tarball), { force: true });
    run('pnpm', ['pack', '--pack-destination', out], dir);
    if (!existsSync(path.join(out, tarball))) throw new Error(`pnpm pack didn't make ${tarball}`);
  }
}

/** Publishes the tarballs in `from`, in order: @replyo/react needs @replyo/client. */
function publish(from) {
  const [major, minor] = execFileSync('npm', ['--version'])
    .toString()
    .trim()
    .split('.')
    .map(Number);
  if (!dryRun && ci && (major < 11 || (major === 11 && minor < 5))) {
    throw new Error('Trusted publishing needs npm 11.5.1 or newer.');
  }
  for (const { tarball } of PACKAGES) {
    const file = path.join(from, tarball);
    if (!existsSync(file)) throw new Error(`${file} is missing: pack it first (--pack ${from}).`);
    run('npm', [
      'publish',
      file,
      '--access',
      'public',
      ...(ci && !dryRun ? ['--provenance'] : []),
      ...(dryRun ? ['--dry-run'] : []),
    ]);
  }
}

if (publishFrom) {
  publish(publishFrom);
} else {
  const out = packTo ?? mkdtempSync(path.join(tmpdir(), 'replyo-kit-'));
  pack(out);
  if (!packTo) publish(out);
}
console.log(
  packTo
    ? `Packed ${versions[0]} into ${packTo}.`
    : dryRun
      ? `Dry run done: ${versions[0]} would be published.`
      : `Published ${versions[0]}.`,
);
