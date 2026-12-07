// Points `.cft-managed` at a CftToken build's compiled contract (`<build>/contract/managed`), after checking that the
// build has every circuit the page proves and was compiled with the Compact version the page runs on.
//
//   node scripts/link-cft.mjs [cft-dir]        default: $CFT_DIR
//
// A CftToken build is cft-client's `contract/CftToken.compact` compiled with Compact 0.36.1 (see docs/page.md).

import { existsSync, lstatSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LINK = join(PAGE, '.cft-managed');
const COMPILER = '0.36.1';
const RUNTIME = '0.21.0';
const CIRCUITS = ['register', 'mint', 'transfer', 'sweep', 'publishMetadata'];

function fail(message) {
  console.error(`link-cft: ${message}`);
  process.exit(1);
}

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

const dir = process.argv[2] ?? process.env.CFT_DIR;
if (!dir) fail('usage: link-cft.mjs <CftToken build> (or set CFT_DIR)');
const managed = join(resolve(dir), 'contract', 'managed');
if (!existsSync(join(managed, 'contract', 'index.js'))) fail(`${managed} has no compiled contract (contract/index.js)`);
let manifest;
try {
  manifest = JSON.parse(readFileSync(join(managed, 'compiler', 'contract-manifest.json'), 'utf8'));
} catch {
  fail(`${managed} has no readable compiler/contract-manifest.json`);
}
if (manifest['compiler-version'] !== COMPILER || manifest['runtime-version'] !== RUNTIME) {
  fail(`the build was compiled with Compact ${manifest['compiler-version']} (runtime ${manifest['runtime-version']}); the page needs ${COMPILER} (runtime ${RUNTIME})`);
}
for (const c of CIRCUITS) {
  for (const f of [`keys/${c}.prover`, `keys/${c}.verifier`, `zkir/${c}.bzkir`]) {
    if (!existsSync(join(managed, f))) fail(`${managed} has no ${f}`);
  }
}
if (existsSync(LINK) || isLink(LINK)) {
  if (!isLink(LINK)) fail(`${LINK} exists and is not a symbolic link`);
  unlinkSync(LINK);
}
symlinkSync(managed, LINK, 'dir');
console.log(`link-cft: .cft-managed -> ${managed}`);
