// Prover keys kept in the browser's storage across reloads, the line at the top of the page, and the Config card's
// stored-keys line, in Chromium through a slow link to the page's host (slow-link.ts). The page's own fetch path
// (zk-fetch.ts, key-store.ts, log.ts, bundled here: the provider itself needs the ledger's WASM) downloads UmbraCft's
// transfer prover key once and stores it; after a reload the same fetch reads it from the browser's storage and the
// host sends nothing. The line at the top is hidden when nothing is in flight and shows while the download runs.
// Needs PASSPORT_DIR and CFT_DIR (the UmbraCft build).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

import { StubWallet } from '../evm-stub.ts';
import { openPage, standIn, startHost, type OpenPage, type RunningHost, type StandIn } from './harness.ts';
import { startSlowLink } from './slow-link.ts';

const PAGE = fileURLToPath(new URL('../../', import.meta.url));
type Bundle = typeof import('../../src/zk-fetch.ts') & typeof import('../../src/key-store.ts') & typeof import('../../src/log.ts');

let indexer: StandIn;
let host: RunningHost;
let slow: Awaited<ReturnType<typeof startSlowLink>>;
let script: string;
let manifestSha256: string;
let keyBytes: number;
before(async () => {
  if (!process.env.CFT_DIR) throw new Error('set CFT_DIR to the UmbraCft build');
  keyBytes = statSync(join(process.env.CFT_DIR, 'contract', 'managed', 'keys', 'transfer.prover')).size;
  indexer = await standIn((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"contractAction":null}}'));
  host = await startHost({ PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0`, PAGE_HOST_BLOCKFROST_PROJECT_ID: 'standinBlockfrostKeyForCftTests01' });
  slow = await startSlowLink(host.url);
  // The page pins this hash at build time from the same build.
  const manifest = new Uint8Array(await (await fetch(`${host.url}/zk/cft/compiler/contract-manifest.json`)).arrayBuffer());
  manifestSha256 = createHash('sha256').update(manifest).digest('hex');
  script = (await build({
    stdin: {
      contents: "export { zkFetch } from './src/zk-fetch.ts'; export { KeyStore, CACHE_PREFIX } from './src/key-store.ts'; export { logCall } from './src/log.ts';",
      resolveDir: PAGE,
      loader: 'ts',
    },
    bundle: true, write: false, format: 'iife', globalName: 'pageZk', platform: 'browser', logLevel: 'silent',
  })).outputFiles[0]!.text;
});
after(async () => {
  await slow.close();
  await host.close();
  await indexer.close();
});

const zkBytes = () => host.host.counts.zkBytes;

/** The line at the top of the page as it is drawn: shown or not, its fill, and its animation. */
const busyLine = (o: OpenPage) =>
  o.page.$eval('#busyLine', (line) => {
    const box = line.getBoundingClientRect();
    const bar = line.querySelector('i')!;
    return {
      shown: getComputedStyle(line).display !== 'none' && box.height > 0,
      top: box.top,
      height: box.height,
      known: line.classList.contains('known'),
      fill: bar.style.width,
      animation: getComputedStyle(bar).animationName,
    };
  });

/** Waits until nothing the page started on load is in flight. */
const idle = (o: OpenPage) => o.page.waitForFunction(() => (document.getElementById('busyLine') as HTMLElement).hidden);

/** Starts the page's fetch of the transfer prover key; `window.fetched` ends once it is read and, if it can be, stored. */
async function startFetch(o: OpenPage): Promise<void> {
  await o.page.addScriptTag({ content: script });
  await o.page.evaluate((hash) => {
    const z = (window as unknown as { pageZk: Bundle }).pageZk;
    const store = new z.KeyStore();
    const get = z.zkFetch({ base: `${location.origin}/zk/cft`, manifestSha256: hash, store });
    (window as unknown as { fetched: Promise<number> }).fetched = (async () => {
      const bytes = (await (await get(`${location.origin}/zk/cft/keys/transfer.prover`)).arrayBuffer()).byteLength;
      for (let i = 0; i < 400 && (await store.summary()).files === 0; i++) await new Promise((r) => setTimeout(r, 50));
      return bytes;
    })();
  }, manifestSha256);
}
const fetched = (o: OpenPage) => o.page.evaluate(() => (window as unknown as { fetched: Promise<number> }).fetched);
const lastLine = (o: OpenPage) =>
  o.page.$$eval('#entries .entry:not(.mark)', (es) => es.map((e) => ({ what: e.querySelector('.what')!.textContent, res: e.querySelector('.res')!.textContent })));

test('a downloaded prover key is stored; after a reload it is read from the browser\'s storage; the top line shows only while a request is in flight', async () => {
  const o = await openPage(slow.url, StubWallet.random());
  try {
    await idle(o);
    const before = await busyLine(o);
    assert.equal(before.shown, false, 'nothing in flight: no line');

    const zkBefore = zkBytes();
    await startFetch(o);
    // During the download: the line at the very top, 3 px, filling to the download's fraction.
    await o.page.waitForFunction(() => /MiB/.test(document.querySelector('#entries .entry:last-child .res')?.textContent ?? ''));
    const during = await busyLine(o);
    assert.equal(during.shown, true, 'the line shows while the download is in flight');
    assert.deepEqual([during.top, during.height], [0, 3]);
    assert.equal(during.known, true, 'a download with a known total fills the line');
    assert.match(during.fill, /^\d+(\.\d+)?%$/);
    assert.equal(await fetched(o), keyBytes);
    assert.equal(zkBytes() - zkBefore, keyBytes, 'downloaded once');
    await idle(o);
    assert.equal((await busyLine(o)).shown, false, 'every entry has ended: no line');
    const lines = await lastLine(o);
    assert.deepEqual(lines.map((l) => l.what), ['page host · GET keys/transfer.prover', 'browser storage · PUT keys/transfer.prover']);
    assert.match(lines[1]!.res!, /^stored · 94 MiB · persistent: (yes|no) · \d+ ms$/);

    // A reload: the page keeps its own build's caches; the same fetch reads the stored key and the host sends nothing.
    await o.page.reload();
    await o.page.waitForSelector('body[data-ready="true"]');
    await idle(o);
    const zkReload = zkBytes();
    await startFetch(o);
    assert.equal(await fetched(o), keyBytes);
    assert.equal(zkBytes() - zkReload, 0, 'nothing from the host');
    const again = await lastLine(o);
    assert.deepEqual(again.at(-1), { what: 'browser storage · GET keys/transfer.prover', res: again.at(-1)!.res });
    assert.match(again.at(-1)!.res!, /^from browser storage · 94 MiB · \d+ ms$/);

    // The Config card: the stored key against what is available, and Clear.
    await o.page.click('#cfgHead');
    await o.page.waitForFunction(() => /^Stored proving keys: \d/.test(document.getElementById('cfgKeys')!.textContent ?? ''));
    assert.match((await o.page.textContent('#cfgKeys'))!, /^Stored proving keys: 1 file, 94 MiB of [\d,]+ MiB available; persistent: (yes|no)\.$/);
    await o.page.click('#cfgClearKeys');
    await o.page.waitForFunction(() => /^Stored proving keys: 0 files, 0 MiB/.test(document.getElementById('cfgKeys')!.textContent ?? ''));
    assert.match((await o.page.textContent('#cfgMsg'))!, /^Stored proving keys cleared/);
    const left = await o.page.evaluate(async (prefix) => (await caches.keys()).filter((n) => n.startsWith(prefix)), 'umbra-evm-zk-');
    assert.deepEqual(left, []);
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('at start the page deletes the stored files of other builds and keeps its own', async () => {
  const o = await openPage(slow.url, StubWallet.random());
  try {
    await o.page.evaluate(async ([old, own]) => {
      for (const name of [old!, own!]) await (await caches.open(name)).put('https://zk.invalid/keys/x.prover', new Response('x'));
    }, [`umbra-evm-zk-${'ab'.repeat(32)}`, `umbra-evm-zk-${manifestSha256}`]);
    await o.page.reload();
    await o.page.waitForSelector('body[data-ready="true"]');
    await o.page.waitForFunction(async () => !(await caches.keys()).some((n) => n.endsWith('ab'.repeat(32))));
    assert.deepEqual(await o.page.evaluate(async () => (await caches.keys()).filter((n) => n.startsWith('umbra-evm-zk-'))), [`umbra-evm-zk-${manifestSha256}`]);
  } finally {
    await o.close();
  }
});

test('an open request reads "ongoing" with a ticking elapsed time and moves the top line; reduced motion gets a still line', async () => {
  const o = await openPage(slow.url, StubWallet.random());
  try {
    await idle(o);
    await o.page.addScriptTag({ content: script });
    await o.page.evaluate(() => {
      const z = (window as unknown as { pageZk: Bundle }).pageZk;
      (window as unknown as { open: ReturnType<Bundle['logCall']> }).open = z.logCall('relay', 'POST relay/submit');
    });
    const texts: string[] = [];
    for (let i = 0; i < 6; i++) {
      texts.push((await o.page.textContent('#entries .entry:last-child .res'))!);
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(texts.every((t) => /^ongoing · \d+ s$/.test(t)), texts.join(' | '));
    assert.ok(Number(/(\d+) s$/.exec(texts.at(-1)!)![1]) >= 2, `ticking: ${texts.join(' | ')}`);
    const moving = await busyLine(o);
    assert.equal(moving.shown, true);
    assert.equal(moving.known, false);
    assert.equal(moving.animation, 'busy', 'an unknown length: the moving line');
    await o.page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal((await busyLine(o)).animation, 'none', 'reduced motion: a still line');
    await o.page.evaluate(() => (window as unknown as { open: ReturnType<Bundle['logCall']> }).open.done('ok'));
    assert.equal((await busyLine(o)).shown, false);
    assert.match((await o.page.textContent('#entries .entry:last-child .res'))!, /^ok · \d+ ms$/);
  } finally {
    await o.close();
  }
});
