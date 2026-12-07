// Bundles the deposit script against a Passport build's own packages, or type-checks it.
//
//   PASSPORT_DIR=<passport build> node test/deposit/build.mjs <out dir>   writes <out dir>/deposit-shielded.mjs
//   PASSPORT_DIR=<passport build> node test/deposit/build.mjs --check     type-checks deposit-shielded.ts
//
// Both link test/deposit/.passport to <passport build>/contract (git-ignored). The bundle's directory gets a
// node_modules link to that tree's packages, so the script and Passport's code share one copy of every package (two
// copies of the onchain runtime refuse each other's objects). The bundler is the Passport tree's own esbuild. The
// type-check settings are in tsconfig.check.json, not tsconfig.json: esbuild would apply their `paths` and bundle the
// packages they map instead of leaving them external.

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = resolve(HERE, '..', '..');

const passportDir = process.env.PASSPORT_DIR?.trim();
if (!passportDir) throw new Error('set PASSPORT_DIR to the Passport build');
const contract = resolve(passportDir, 'contract');
const nodeModules = join(contract, 'node_modules');
if (!existsSync(join(nodeModules, '@midnightntwrk', 'wallet-sdk-facade'))) throw new Error(`${nodeModules} has no wallet SDK: install the Passport build first`);

/** Points `link` at `target`, replacing an earlier link (lstat: the link itself, never what it points to). */
function relink(link, target) {
  if (lstatSync(link, { throwIfNoEntry: false })) unlinkSync(link);
  symlinkSync(target, link);
}

relink(join(HERE, '.passport'), contract);

const out = process.argv[2];
if (!out) throw new Error('usage: build.mjs <out dir> | --check');
if (out === '--check') {
  execFileSync(join(PAGE, 'node_modules', '.bin', 'tsc'), ['-p', join(HERE, 'tsconfig.check.json')], { stdio: 'inherit' });
} else {
  mkdirSync(out, { recursive: true });
  relink(join(out, 'node_modules'), nodeModules);
  const file = join(out, 'deposit-shielded.mjs');
  execFileSync(
    join(nodeModules, '.bin', 'esbuild'),
    [
      join(HERE, 'deposit-shielded.ts'),
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--target=node22',
      '--packages=external',
      '--log-level=warning',
      `--alias:@passport=${contract}`,
      `--outfile=${file}`,
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
  process.stdout.write(`${file}\n`);
}
