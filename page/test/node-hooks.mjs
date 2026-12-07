// Lets Node run the page's TypeScript as Vite builds it: a relative `./x.js` import loads `./x.ts` when there is no
// `x.js`, and `passport-managed/…` loads from the compiled contract of the Passport build in $PASSPORT_DIR.
// Also caps the request bodies Chromium copies into Playwright's network events (see `load` below).
// Used as `node --import ./test/node-hooks.mjs`.

import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MANAGED = 'passport-managed/';
const CHROMIUM_NETWORK_ENABLE = 'session.send("Network.enable"),\n          this._updateProtocolRequestInterceptionForSession(';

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
  // Playwright enables Chromium's network events with no body limit, so every request event carries the whole body,
  // as text and as base64. A proving request holds the circuit's prover key (136 to 544 MiB), and its event exceeds
  // Node's longest string in Playwright's pipe: the test process fails and loses the browser. With the cap, a body
  // over 4 MiB (only the proof server's /prove) is still reported as a request, without its content.
  load(url, context, nextLoad) {
    const out = nextLoad(url, context);
    if (!url.endsWith('/playwright-core/lib/coreBundle.js')) return out;
    const source = String(out.source);
    if (source.split(CHROMIUM_NETWORK_ENABLE).length !== 2) {
      throw new Error('test/node-hooks.mjs: this playwright-core has no Chromium Network.enable call to cap; check the hook against it');
    }
    return { ...out, source: source.replace(CHROMIUM_NETWORK_ENABLE, CHROMIUM_NETWORK_ENABLE.replace('"Network.enable"', `"Network.enable", { maxPostDataSize: ${4 * 2 ** 20} }`)) };
  },
});
