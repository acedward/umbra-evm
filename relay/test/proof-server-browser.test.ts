// Plan P1.5 step 2: does the user's proof server answer a browser's cross-origin requests? A page served at
// http://localhost:<port> in headless Chromium posts midnight-js's /check and /prove requests to the proof server with
// fetch (application/octet-stream, so the browser sends a CORS preflight first); the proved call then goes to the relay
// and must land. Run against the stock proof server (9.0.2) and Passport's (9.0.0-rc.8). Needs the localnet, the
// compiled counter and a Chromium (TEST_CHROMIUM, or Playwright's cached headless shell).

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { findChromium, launchBrowser, proofBridge, type Browser } from './helpers/browser.ts';
import { GENESIS_SEED, localnet } from './helpers/env.ts';
import { dust, waitForTx } from './helpers/indexer.ts';
import { startRelay, workDir, type RelayProcess } from './helpers/relay-process.ts';

const env = localnet();
const chromium = findChromium();
const skip = env === undefined ? 'no localnet' : chromium === undefined ? 'no Chromium: set TEST_CHROMIUM' : false;

const TOKEN = `browser-test-${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** The proof server's answer to a preflight and to a GET, as the browser would see the headers. */
async function corsHeaders(proofServer: string, origin: string) {
  const preflight = await fetch(`${proofServer}/prove`, {
    method: 'OPTIONS',
    headers: {
      origin,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type',
      'access-control-request-private-network': 'true',
    },
  });
  const version = await fetch(`${proofServer}/version`, { headers: { origin } });
  const pick = (r: Response) => ({
    status: `${r.status} ${r.statusText}`,
    allowOrigin: r.headers.get('access-control-allow-origin'),
    allowMethods: r.headers.get('access-control-allow-methods'),
    allowHeaders: r.headers.get('access-control-allow-headers'),
    allowCredentials: r.headers.get('access-control-allow-credentials'),
    allowPrivateNetwork: r.headers.get('access-control-allow-private-network'),
    maxAge: r.headers.get('access-control-max-age'),
  });
  return { preflight: pick(preflight), version: { ...pick(version), body: await version.text() } };
}

describe("the user's proof server answers a browser page's cross-origin requests", { skip }, () => {
  let relay: RelayProcess;
  let browser: Browser;
  let run: string;
  let client: typeof import('./helpers/counter-client.ts');
  let counter = '';
  const relayOpts = { url: '', token: TOKEN };
  const results: Record<string, unknown> = { startedAt: new Date().toISOString() };

  before(async () => {
    client = await import('./helpers/counter-client.ts');
    run = workDir(env!.workDir, `browser-${new Date().toISOString().replace(/[:.]/g, '')}`);
    relay = await startRelay({
      env: env!,
      stateDir: path.join(env!.workDir, 'browser-relay-state'),
      seed: GENESIS_SEED,
      extraEnv: { RELAY_TOKEN: TOKEN },
      logFile: path.join(run, 'relay.log'),
    });
    relayOpts.url = relay.url;
    counter = (await client.deployCounter(env!, relayOpts)).address;
    browser = await launchBrowser(chromium!);
    results.browser = browser.version;
  });

  after(async () => {
    if (browser) await browser.close();
    if (relay) await relay.stop();
    if (run) writeFileSync(path.join(run, 'results.json'), JSON.stringify(results, null, 2));
  });

  const servers = [
    ['stock 9.0.2', () => env?.stockProofServer],
    ['Passport 9.0.0-rc.8', () => env?.userProofServer],
  ] as const;

  for (const [label, url] of servers) {
    it(`${label}: preflight, /prove from http://localhost:<port>, and the call lands through the relay`, { skip: url() ? false : `no ${label} proof server` }, async () => {
      const bridge = await proofBridge(browser, url()!);
      try {
        const headers = await corsHeaders(url()!, bridge.origin);
        assert.equal(headers.preflight.status.split(' ')[0], '200');
        assert.equal(headers.preflight.allowOrigin, bridge.origin);
        assert.match(headers.preflight.allowHeaders ?? '', /content-type/i);
        assert.match(headers.preflight.allowMethods ?? '', /POST/);

        const before = await client.counterValue(env!, counter);
        const inc = await client.provedIncrement(env!, relayOpts, counter, bridge.url);
        assert.ok(bridge.exchanges.length > 0, 'the proof requests went through the page');
        for (const x of bridge.exchanges) {
          assert.equal(x.error, undefined, `${x.route}: ${x.error}`);
          assert.equal(x.status, 200, x.route);
          assert.equal(x.allowOrigin, bridge.origin, x.route);
        }
        const r = await fetch(`${relay.url}/relay`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ tx: hex(inc.bytes) }),
        });
        const j = (await r.json()) as Record<string, any>;
        assert.equal(r.status, 200, JSON.stringify(j));
        const t = await waitForTx(env!.indexerHttp, { identifier: j.txId });
        assert.equal(t.status, 'SUCCESS');
        assert.equal(await client.counterValue(env!, counter), before + 1n);
        results[label] = {
          proofServer: url(),
          pageOrigin: bridge.origin,
          headers,
          exchanges: bridge.exchanges,
          browserNetwork: bridge.events
            .filter((e) => String(e.response?.url ?? '').startsWith(url()!))
            .map((e) => ({ type: e.type, url: e.response.url, status: `${e.response.status} ${e.response.statusText}`.trim() })),
          proveMs: inc.proveMs,
          txId: j.txId,
          feeDust: dust(t.feeSpecks),
        };
      } finally {
        await bridge.close();
      }
    });
  }
});
