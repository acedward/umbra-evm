#!/usr/bin/env node
// Keeps `vendor/passport/` equal to a Passport build's client sources plus `vendor/passport/browser.patch`, and links
// the build's compiled contract for the page's build.
//
//   node scripts/vendor-passport.mjs --check [passport-dir]       fail if the committed copy differs from source + patch
//   node scripts/vendor-passport.mjs --write [passport-dir]       regenerate the copy from source + patch
//   node scripts/vendor-passport.mjs --make-patch [passport-dir]  rewrite browser.patch from source and the copy
//   node scripts/vendor-passport.mjs --link [passport-dir]        point `.passport-managed` at the build's compiled contract
//
// `passport-dir` defaults to $PASSPORT_DIR: a Midnight Passport tree built with Compact 0.36.1 (its
// `contract/src/wallet/*.ts` and its compiled `contract/contracts/managed/`). The script needs `git` on the PATH (for
// `git apply` and `git diff --no-index`).

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = join(PAGE, 'vendor', 'passport');
const PATCH = join(VENDOR, 'browser.patch');
const LINK = join(PAGE, '.passport-managed');
/** Files copied verbatim from the Passport tree, relative to it and to `vendor/passport/`. */
const LICENCE = 'LICENCE';
const WALLET = join('src', 'wallet');
const WALLET_IN_TREE = join('contract', 'src', 'wallet');

function fail(message) {
  console.error(`vendor-passport: ${message}`);
  process.exit(1);
}

function passportDir(arg) {
  const dir = arg ?? process.env.PASSPORT_DIR;
  if (!dir) fail('give the Passport build directory as an argument or in PASSPORT_DIR');
  const abs = resolve(dir);
  if (!existsSync(join(abs, WALLET_IN_TREE))) fail(`${abs} has no ${WALLET_IN_TREE}/`);
  return abs;
}

function walletFiles(dir) {
  return readdirSync(dir).filter((f) => f.endsWith('.ts')).sort();
}

/** The unpatched upstream files, laid out as `vendor/passport/` lays them out. */
function stageUpstream(passport, into) {
  mkdirSync(join(into, WALLET), { recursive: true });
  cpSync(join(passport, LICENCE), join(into, LICENCE));
  for (const f of walletFiles(join(passport, WALLET_IN_TREE))) {
    cpSync(join(passport, WALLET_IN_TREE, f), join(into, WALLET, f));
  }
}

/** Upstream plus the patch, in a fresh temporary directory. */
function stagePatched(passport) {
  const tmp = mkdtempSync(join(tmpdir(), 'vendor-passport-'));
  stageUpstream(passport, tmp);
  execFileSync('git', ['apply', '-p1', '--whitespace=nowarn', PATCH], { cwd: tmp, stdio: 'inherit' });
  return tmp;
}

function vendoredFiles() {
  return [LICENCE, ...walletFiles(join(VENDOR, WALLET)).map((f) => join(WALLET, f))];
}

function check(passport) {
  const tmp = stagePatched(passport);
  try {
    const expected = [LICENCE, ...walletFiles(join(tmp, WALLET)).map((f) => join(WALLET, f))];
    const actual = vendoredFiles();
    const differences = [];
    for (const f of new Set([...expected, ...actual])) {
      const a = join(tmp, f);
      const b = join(VENDOR, f);
      if (!existsSync(a)) differences.push(`${f}: not in the Passport tree`);
      else if (!existsSync(b)) differences.push(`${f}: missing from vendor/passport/`);
      else if (!readFileSync(a).equals(readFileSync(b))) differences.push(`${f}: differs from source + patch`);
    }
    if (differences.length) fail(`vendor/passport/ is out of date:\n  ${differences.join('\n  ')}`);
    console.log(`vendor-passport: ${expected.length} files match ${passport} + browser.patch`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function write(passport) {
  const tmp = stagePatched(passport);
  try {
    rmSync(join(VENDOR, WALLET), { recursive: true, force: true });
    cpSync(join(tmp, WALLET), join(VENDOR, WALLET), { recursive: true });
    cpSync(join(tmp, LICENCE), join(VENDOR, LICENCE));
    console.log(`vendor-passport: wrote vendor/passport/ from ${passport} + browser.patch`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function makePatch(passport) {
  const tmp = mkdtempSync(join(tmpdir(), 'vendor-passport-'));
  try {
    stageUpstream(passport, join(tmp, 'a'));
    mkdirSync(join(tmp, 'b', WALLET), { recursive: true });
    for (const f of vendoredFiles()) cpSync(join(VENDOR, f), join(tmp, 'b', f));
    let diff = '';
    try {
      execFileSync('git', ['diff', '--no-index', '--no-color', '--no-prefix', 'a', 'b'], { cwd: tmp, encoding: 'utf8' });
    } catch (e) {
      if (e.status !== 1) throw e; // 1 = the trees differ
      diff = e.stdout;
    }
    // `--no-prefix` keeps the `a/` and `b/` directory names as the patch's prefixes, so `git apply -p1` strips them.
    writeFileSync(PATCH, diff);
    console.log(`vendor-passport: wrote browser.patch (${diff.split('\n').filter((l) => l.startsWith('diff --git')).length} files)`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function link(passport) {
  const managed = join(passport, 'contract', 'contracts', 'managed');
  if (!existsSync(join(managed, 'account', 'contract', 'index.js'))) {
    fail(`${managed} has no compiled account contract (account/contract/index.js)`);
  }
  if (existsSync(LINK) || isLink(LINK)) {
    if (!isLink(LINK)) fail(`${LINK} exists and is not a symbolic link`);
    unlinkSync(LINK);
  }
  symlinkSync(managed, LINK, 'dir');
  console.log(`vendor-passport: .passport-managed -> ${managed}`);
}

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

const [mode, arg] = process.argv.slice(2);
const actions = { '--check': check, '--write': write, '--make-patch': makePatch, '--link': link };
if (!actions[mode]) fail(`usage: vendor-passport.mjs ${Object.keys(actions).join('|')} [passport-dir]`);
actions[mode](passportDir(arg));
