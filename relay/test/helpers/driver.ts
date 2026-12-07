// Client drivers that must use another project's packages (Passport PR 188, cft-client): bundled with esbuild into a
// directory whose node_modules links to that project's own, so the driver and the project's code share one copy of
// every package (two copies of the onchain runtime refuse each other's objects). The driver prints `RESULT {json}`.

import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The relay's own esbuild (0.28.1, Passport's version too): only the binary is used, never its packages. */
const ESBUILD = path.resolve(TEST_DIR, '..', 'node_modules', '.bin', 'esbuild');

export interface BundleOptions {
  /** The driver, relative to relay/test. */
  entry: string;
  outDir: string;
  /** The node_modules the bundle runs against. */
  nodeModules: string;
  alias?: Record<string, string>;
}

export function bundleDriver(o: BundleOptions): string {
  mkdirSync(o.outDir, { recursive: true });
  const link = path.join(o.outDir, 'node_modules');
  // The link of an earlier bundle in the same directory (lstat: the link itself, never the directory it points to).
  if (lstatSync(link, { throwIfNoEntry: false })) unlinkSync(link);
  symlinkSync(o.nodeModules, link);
  const out = path.join(o.outDir, `${path.basename(o.entry, '.ts')}.mjs`);
  execFileSync(
    ESBUILD,
    [
      path.join(TEST_DIR, o.entry),
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--target=node22',
      '--packages=external',
      '--log-level=warning',
      ...Object.entries(o.alias ?? {}).map(([k, v]) => `--alias:${k}=${v}`),
      `--outfile=${out}`,
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
  return out;
}

/**
 * Bundles a Passport driver (`passport/<name>.ts`) against the Passport tree `passportDir`: `@passport` is its
 * `contract/`, and `@passport-stack` the stack file for the midnight-js version the tree pins (stack-rc.ts for a
 * 5.0.0 release candidate, stack-5.ts otherwise).
 */
export function passportBundle(passportDir: string, entry: string, outDir: string): string {
  const contract = path.join(passportDir, 'contract');
  const nodeModules = path.join(contract, 'node_modules');
  const version = String(
    JSON.parse(readFileSync(path.join(nodeModules, '@midnight-ntwrk', 'midnight-js-contracts', 'package.json'), 'utf8')).version,
  );
  const stack = version.startsWith('5.0.0-') ? 'stack-rc.ts' : 'stack-5.ts';
  return bundleDriver({
    entry,
    outDir,
    nodeModules,
    alias: { '@passport': contract, '@passport-stack': path.join(TEST_DIR, 'passport', stack) },
  });
}

/** Runs a bundled driver and returns its RESULT object; its output is appended to `logFile`. */
export function runDriver<T>(file: string, args: unknown, logFile: string, timeoutMs = 30 * 60_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file, JSON.stringify(args)], {
      cwd: path.dirname(file),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const take = (b: Buffer) => {
      const text = b.toString('utf8');
      appendFileSync(logFile, text);
      output += text;
    };
    child.stdout!.on('data', take);
    child.stderr!.on('data', take);
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      const lines = output.split('\n');
      const result = lines.find((l) => l.startsWith('RESULT '));
      if (code === 0 && result) resolve(JSON.parse(result.slice('RESULT '.length)) as T);
      else {
        // The error lines first (a stack trace's tail is all frames), then the last lines.
        const errors = lines.filter((l) => /Error/.test(l)).slice(0, 5);
        reject(new Error(`the driver exited with ${code}: ${[...errors, ...lines.filter(Boolean).slice(-5)].join(' | ')}`));
      }
    });
  });
}
