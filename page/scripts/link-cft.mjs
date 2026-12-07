// Points `.cft-managed` at an UmbraCft build's compiled contract (`<build>/contract/managed`), after checking that the
// build is UmbraCft, has every circuit's files and was compiled with the Compact version the page runs on.
//
//   node scripts/link-cft.mjs [cft-dir]        default: $CFT_DIR
//
// An UmbraCft build is `umbra-cft/contract/UmbraCft.compact` compiled with Compact 0.36.1 (see umbra-cft/README.md).
// The page proves register, mint, sweep and transfer; midnight-js checks every circuit's verifier key against the
// deployed token, so the build needs all six.

import { existsSync, lstatSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LINK = join(PAGE, '.cft-managed');
const COMPILER = '0.36.1';
const RUNTIME = '0.21.0';
const CIRCUITS = ['register', 'mint', 'sweep', 'transfer', 'clearMemos', 'publishMetadata'];
/** The witness only UmbraCft has, of the contracts built on OpenZeppelin's ConfidentialFungibleToken. */
const UMBRA_CFT_WITNESS = 'wit_MetadataAuthoritySK';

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

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    fail(`${path} is missing or not JSON`);
  }
}

const dir = process.argv[2] ?? process.env.CFT_DIR;
if (!dir) fail('usage: link-cft.mjs <UmbraCft build> (or set CFT_DIR)');
const managed = join(resolve(dir), 'contract', 'managed');
if (!existsSync(join(managed, 'contract', 'index.js'))) fail(`${managed} has no compiled contract (contract/index.js)`);
const manifest = readJson(join(managed, 'compiler', 'contract-manifest.json'));
if (manifest['compiler-version'] !== COMPILER || manifest['runtime-version'] !== RUNTIME) {
  fail(`the build was compiled with Compact ${manifest['compiler-version']} (runtime ${manifest['runtime-version']}); the page needs ${COMPILER} (runtime ${RUNTIME})`);
}
const info = readJson(join(managed, 'compiler', 'contract-info.json'));
const circuits = (info.circuits ?? []).map((c) => c.name).sort();
if (JSON.stringify(circuits) !== JSON.stringify([...CIRCUITS].sort())) {
  fail(`the build's circuits are ${circuits.join(', ')}; UmbraCft has ${CIRCUITS.join(', ')}`);
}
if (!(info.witnesses ?? []).some((w) => w.name === UMBRA_CFT_WITNESS)) fail(`the build has no witness ${UMBRA_CFT_WITNESS}: it is not UmbraCft`);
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
