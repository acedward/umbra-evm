// Lets Node run the page's TypeScript as Vite builds it: a relative `./x.js` import loads `./x.ts` when there is no
// `x.js`, and `passport-managed/…` loads from the compiled contract of the Passport build in $PASSPORT_DIR.
// Used as `node --import ./test/node-hooks.mjs`.

import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MANAGED = 'passport-managed/';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(MANAGED)) {
      const dir = process.env.PASSPORT_DIR;
      if (!dir) throw new Error(`${specifier}: set PASSPORT_DIR to the Passport build`);
      const file = join(resolve(dir), 'contract', 'contracts', 'managed', specifier.slice(MANAGED.length));
      return nextResolve(pathToFileURL(file).href, context);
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
