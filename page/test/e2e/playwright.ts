// Playwright for the browser tests, with the request bodies Chromium copies into its network events capped.
//
// Playwright enables Chromium's network events with no body limit, so every request event carries the whole body, as
// text and as base64. A proving request holds the circuit's prover key (136 to 544 MiB), and its event exceeds
// Node's longest string in Playwright's pipe: the test fails. A load hook adds a 4 MiB `maxPostDataSize` to
// playwright-core's one Chromium `Network.enable` call, so a larger body (only the proof server's `/prove`) is still
// reported as a request, without its content. The hook is registered here, before playwright-core loads, and only in
// the processes that run a browser.

import { registerHooks } from 'node:module';

const CHROMIUM_NETWORK_ENABLE = 'session.send("Network.enable"),\n          this._updateProtocolRequestInterceptionForSession(';
const MAX_POST_DATA_SIZE = 4 * 2 ** 20;

registerHooks({
  load(url, context, nextLoad) {
    const out = nextLoad(url, context);
    if (!url.endsWith('/playwright-core/lib/coreBundle.js')) return out;
    const source = String(out.source);
    if (source.split(CHROMIUM_NETWORK_ENABLE).length !== 2) {
      throw new Error('test/e2e/playwright.ts: this playwright-core has no Chromium Network.enable call to cap; check the hook against it');
    }
    const capped = CHROMIUM_NETWORK_ENABLE.replace('"Network.enable"', `"Network.enable", { maxPostDataSize: ${MAX_POST_DATA_SIZE} }`);
    return { ...out, source: source.replace(CHROMIUM_NETWORK_ENABLE, capped) };
  },
});

export const { chromium } = await import('playwright-core');
export type { Browser, BrowserContext, Page } from 'playwright-core';
