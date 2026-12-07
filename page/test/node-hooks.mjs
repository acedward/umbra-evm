// Lets Node run the page's TypeScript as Vite builds it: a relative `./x.js` import loads `./x.ts` when there is no
// `x.js`, `passport-managed/…` loads from the compiled contract of the Passport build in $PASSPORT_DIR, and
// `cft-managed/…` from the compiled UmbraCft of the build in $CFT_DIR. A package the compiled contracts import (the
// Compact runtime) loads from the page's own dependencies, one copy for the page and the contracts, as Vite's `dedupe`
// does in the page's build.
// Used as `node --import ./test/node-hooks.mjs`.

import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MANAGED = 'passport-managed/';
const CFT_MANAGED = 'cft-managed/';
const PAGE = pathToFileURL(resolve(fileURLToPath(new URL('..', import.meta.url)), 'package.json')).href;

/** Whether `parentURL` is a file of the compiled contracts of the Passport or the UmbraCft build. */
function inManagedBuild(parentURL) {
  if (!parentURL?.startsWith('file:')) return false;
  const file = fileURLToPath(parentURL);
  return [
    process.env.PASSPORT_DIR && join(resolve(process.env.PASSPORT_DIR), 'contract', 'contracts', 'managed'),
    process.env.CFT_DIR && join(resolve(process.env.CFT_DIR), 'contract', 'managed'),
  ].some((dir) => dir && file.startsWith(dir + sep));
}

/** A package name, as opposed to a relative, absolute or `node:` specifier. */
const isBare = (specifier) => !/^(\.{1,2}\/|\/|[a-z]+:)/.test(specifier);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(MANAGED)) {
      const dir = process.env.PASSPORT_DIR;
      if (!dir) throw new Error(`${specifier}: set PASSPORT_DIR to the Passport build`);
      const file = join(resolve(dir), 'contract', 'contracts', 'managed', specifier.slice(MANAGED.length));
      return nextResolve(pathToFileURL(file).href, context);
    }
    if (specifier.startsWith(CFT_MANAGED)) {
      const dir = process.env.CFT_DIR;
      if (!dir) throw new Error(`${specifier}: set CFT_DIR to the UmbraCft build`);
      const file = join(resolve(dir), 'contract', 'managed', specifier.slice(CFT_MANAGED.length));
      return nextResolve(pathToFileURL(file).href, context);
    }
    if (isBare(specifier) && inManagedBuild(context.parentURL)) {
      return nextResolve(specifier, { ...context, parentURL: PAGE });
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js') && context.parentURL) {
      const js = fileURLToPath(new URL(specifier, context.parentURL));
      if (!existsSync(js) && existsSync(js.slice(0, -3) + '.ts')) {
        return nextResolve(specifier.slice(0, -3) + '.ts', context);
      }
    }
    return nextResolve(specifier, context);
  },
});
