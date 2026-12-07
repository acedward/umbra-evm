// A prover key's download from the page's host over a slow link: a Node forwarder in front of the host sends `/zk/`
// files at 20 MB/s (the browser's requests are not intercepted). The page's circuit-file provider downloads one
// proof's files once for its check and prove, and nothing for a second proof of the same circuit (the host's byte
// count). In Chromium, the activity-log line of the download shows a growing "downloading N / T MiB" and ends after
// the last byte, with the MiB and the seconds. Needs PASSPORT_DIR and CFT_DIR (the UmbraCft build).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { httpClientProvingProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { build } from 'esbuild';

import type { LogEntry } from '../../src/log.ts';
import { hostZkConfigProvider, type OneCircuitZkConfigProvider } from '../../src/prover-keys.ts';
import { StubWallet } from '../evm-stub.ts';
import { openPage, standIn, startHost, type RunningHost, type StandIn } from './harness.ts';

const RATE = 20_000_000;
const PAGE = fileURLToPath(new URL('../../', import.meta.url));

/** Sends what passes through at `rate` bytes a second. */
class Throttle extends Transform {
  private sent = 0;
  private readonly start = Date.now();
  constructor(private readonly rate: number) {
    super();
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.sent += chunk.length;
    this.push(chunk);
    const wait = this.start + (this.sent / this.rate) * 1000 - Date.now();
    if (wait > 0) setTimeout(done, wait);
    else done();
  }
}

/** A forwarder to `target` on 127.0.0.1 that sends `/zk/` answers at RATE and everything else as it comes. */
async function startSlowLink(target: string): Promise<{ url: string; close(): Promise<void> }> {
  const t = new URL(target);
  const server: Server = createServer((req, res) => {
    const up = request({ hostname: t.hostname, port: t.port, method: req.method, path: req.url, headers: { ...req.headers, host: t.host } }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      if (req.url?.startsWith('/zk/')) answer.pipe(new Throttle(RATE)).pipe(res);
      else answer.pipe(res);
    });
    up.on('error', () => res.destroy());
    req.pipe(up);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((ok) => {
      server.close(() => ok());
      server.closeAllConnections();
    }),
  };
}

let indexer: StandIn;
let host: RunningHost;
let slow: Awaited<ReturnType<typeof startSlowLink>>;
let circuits: string;
before(async () => {
  if (!process.env.CFT_DIR) throw new Error('set CFT_DIR to the UmbraCft build');
  circuits = join(process.env.CFT_DIR, 'contract', 'managed');
  indexer = await standIn((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"contractAction":null}}'));
  host = await startHost({ PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0`, PAGE_HOST_BLOCKFROST_PROJECT_ID: 'standinBlockfrostKeyForCftTests01' });
  // The host names itself in its Host header check; the forwarder sends the host's own Host header.
  slow = await startSlowLink(host.url);
});
after(async () => {
  await slow.close();
  await host.close();
  await indexer.close();
});

const size = (path: string) => statSync(join(circuits, path)).size;
const zkBytes = () => host.host.counts.zkBytes;

test('one proof\'s check and prove download the circuit\'s files once; a second proof of the same circuit downloads nothing', async (t) => {
  const manifest = new Uint8Array(await (await fetch(`${host.url}/zk/cft/compiler/contract-manifest.json`)).arrayBuffer());
  const lines: { what: string; shown: string[]; done?: string }[] = [];
  const zk: OneCircuitZkConfigProvider = hostZkConfigProvider(`${slow.url}/zk/cft`, createHash('sha256').update(manifest).digest('hex'), {
    log: (what): LogEntry => {
      const line: (typeof lines)[number] = { what, shown: [] };
      lines.push(line);
      return { progress: (text) => void line.shown.push(text), done: (result) => void (line.done = result), fail: (m) => void (line.done = `failed: ${m}`) };
    },
  });
  // What the proof server's `/check` and `/prove` each look up (midnight-js's key-material resolver).
  const lookup = (httpClientProvingProvider('http://proof-server.test', zk) as unknown as { lookupKey(location: string): Promise<unknown> }).lookupKey;

  const before = zkBytes();
  await lookup('transfer'); // check
  await lookup('transfer'); // prove
  const files = size('keys/transfer.prover') + size('keys/transfer.verifier') + size('zkir/transfer.bzkir');
  assert.equal(zkBytes() - before, manifest.length + files, 'the manifest and each of the circuit\'s files once');
  assert.equal(lines.length, 1);
  const mib = Math.round(size('keys/transfer.prover') / 2 ** 20);
  const figures = lines[0]!.shown.map((s) => Number(/^downloading (\d+) \/ (\d+) MiB$/.exec(s)?.[1]));
  assert.ok(lines[0]!.shown.every((s) => s.endsWith(` / ${mib} MiB`)), lines[0]!.shown.join(' | '));
  assert.ok(figures.length >= 5 && figures.every((n, i) => i === 0 || n >= figures[i - 1]!), `a growing figure: ${figures.join(', ')}`);
  t.diagnostic(`log line: ${lines[0]!.shown.join(' | ')} | ${lines[0]!.done}`);
  const seconds = Number(/^200 · (\d+) MiB in ([0-9.]+) s$/.exec(lines[0]!.done ?? '')?.[2]);
  assert.ok(seconds >= (size('keys/transfer.prover') / RATE) * 0.9, `${lines[0]!.done}: at 20 MB/s`);

  const second = zkBytes();
  await lookup('transfer');
  await lookup('transfer');
  assert.equal(zkBytes() - second, 0, 'the second proof downloads nothing');
  assert.equal(lines.length, 1);
});

test('in Chromium, the download\'s log line shows a growing "downloading N / T MiB" and ends after the last byte', async (t) => {
  const script = (await build({
    stdin: { contents: "export { countedDownload } from './src/download.ts'; export { logCall } from './src/log.ts';", resolveDir: PAGE, loader: 'ts' },
    bundle: true, write: false, format: 'iife', globalName: 'pageDownload', platform: 'browser', logLevel: 'silent',
  })).outputFiles[0]!.text;
  const o = await openPage(slow.url, StubWallet.random());
  try {
    await o.page.addScriptTag({ content: script });
    const before = zkBytes();
    await o.page.evaluate(() => {
      const d = (window as unknown as { pageDownload: typeof import('../../src/download.ts') & typeof import('../../src/log.ts') }).pageDownload;
      (window as unknown as { downloaded: Promise<number> }).downloaded = d
        .countedDownload(() => fetch('/zk/cft/keys/transfer.prover'), d.logCall('proof', 'page host · GET keys/transfer.prover'))
        .then((r) => r.arrayBuffer())
        .then((b) => b.byteLength);
    });
    // The line as the page shows it, every 200 ms until it has ended.
    const seen: { text: string; cls: string }[] = [];
    const deadline = Date.now() + 120_000;
    for (;;) {
      const now = await o.page.$eval('#entries .entry:last-child .res', (e) => ({ text: e.textContent ?? '', cls: e.className }));
      if (seen.at(-1)?.text !== now.text) seen.push(now);
      if (now.cls !== 'res' || Date.now() > deadline) break;
      await new Promise((ok) => setTimeout(ok, 200));
    }
    t.diagnostic(`log line: ${seen.map((s) => s.text).join(' | ')}`);
    const length = size('keys/transfer.prover');
    assert.equal(await o.page.evaluate(() => (window as unknown as { downloaded: Promise<number> }).downloaded), length);
    assert.equal(zkBytes() - before, length, 'one download');
    const last = seen.at(-1)!;
    assert.equal(last.cls, 'res ok');
    assert.match(last.text, new RegExp(`^200 · ${Math.round(length / 2 ** 20)} MiB in [0-9.]+ s · \\d+ ms$`));
    // Before the headers the line shows "…" as every open call does.
    const open = seen.slice(0, -1).filter((s) => s.text !== '…');
    const growing = open.map((s) => Number(/^downloading (\d+) \/ \d+ MiB$/.exec(s.text)?.[1]));
    assert.ok(growing.length >= 3 && growing.every((n, i) => Number.isFinite(n) && (i === 0 || n > growing[i - 1]!)), `shown while open: ${seen.map((s) => s.text).join(' | ')}`);
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});
