// The circuit files for the proof server (prover-keys.ts, download.ts), with a fake fetch that counts each file's requests: one
// proof's check and prove download each file once; the next proof of the same circuit downloads nothing; a different
// circuit downloads its own and replaces the kept one; a failed or tampered file is not kept. A prover key's log line
// shows its progress and ends only after the last byte; a cut body fails it.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { httpClientProvingProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';

import type { LogEntry } from '../../src/log.ts';
import { countedDownload, PROGRESS_EVERY_MS } from '../../src/download.ts';
import { hostZkConfigProvider, type OneCircuitZkConfigProvider } from '../../src/prover-keys.ts';

const MiB = 2 ** 20;
const BASE = 'http://page-host.test/zk/cft';
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const filled = (size: number, byte: number) => new Uint8Array(size).fill(byte);

/** The served files of two circuits, with the manifest that certifies them. */
const FILES = new Map<string, Uint8Array>([
  ['keys/transfer.prover', filled(3 * MiB, 1)],
  ['keys/transfer.verifier', filled(2000, 2)],
  ['zkir/transfer.bzkir', filled(3000, 3)],
  ['keys/mint.prover', filled(2 * MiB, 4)],
  ['keys/mint.verifier', filled(2000, 5)],
  ['zkir/mint.bzkir', filled(3000, 6)],
]);
const manifestOf = (files: Map<string, Uint8Array>): Uint8Array => {
  const root: Record<string, Record<string, unknown>> = { 'manifest-version': '1' as never };
  for (const [path, bytes] of files) {
    const [dir, name] = path.split('/') as [string, string];
    root[dir] ??= { type: 'directory' };
    root[dir]![name] = { type: 'file', size: bytes.length, hash: sha256(bytes) };
  }
  return new TextEncoder().encode(JSON.stringify(root));
};
const MANIFEST = manifestOf(FILES);

/** A body in chunks of at most 1 MiB, read as the reader asks for them. */
const chunked = (bytes: Uint8Array, upTo = bytes.length) => {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= upTo) return c.close();
      const end = Math.min(at + MiB, upTo);
      c.enqueue(bytes.slice(at, end));
      at = end;
    },
  });
};

/** A fetch of the page host's files that counts the requests per path; `served` may replace a file's bytes. */
function fakeHost(served: Map<string, Uint8Array> = FILES) {
  const requests = new Map<string, number>();
  const fetch = async (url: string): Promise<Response> => {
    const path = new URL(url).pathname.replace(/^\/zk\/cft\//, '');
    requests.set(path, (requests.get(path) ?? 0) + 1);
    const bytes = path === 'compiler/contract-manifest.json' ? MANIFEST : served.get(path);
    if (!bytes) return new Response('not found', { status: 404, statusText: 'Not Found' });
    return new Response(chunked(bytes), { headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) } });
  };
  return { fetch, requests, count: (path: string) => requests.get(path) ?? 0 };
}

/** A log entry that records what the page would show. */
function recordedEntry() {
  const shown: string[] = [];
  const fractions: (number | undefined)[] = [];
  let done: string | undefined;
  let failed: string | undefined;
  const entry: LogEntry = {
    progress: (text, fraction) => {
      shown.push(text);
      fractions.push(fraction);
    },
    done: (result) => void (done = result),
    fail: (message) => void (failed = message),
  };
  return { entry, shown, fractions, done: () => done, failed: () => failed };
}

/** The page's provider over the fake host; `entries` gets each prover-key download's log line. */
function provider(host: ReturnType<typeof fakeHost>, entries: (ReturnType<typeof recordedEntry> & { what: string })[] = []) {
  return hostZkConfigProvider(BASE, sha256(MANIFEST), {
    fetch: host.fetch,
    log: (what) => {
      const e = { ...recordedEntry(), what };
      entries.push(e);
      return e.entry;
    },
  });
}

/** What the proof server's `/check` and `/prove` each look up for a circuit (midnight-js's key-material resolver). */
const lookupKey = (zk: OneCircuitZkConfigProvider) =>
  (httpClientProvingProvider('http://proof-server.test', zk) as unknown as { lookupKey(location: string): Promise<{ proverKey: Uint8Array } | undefined> }).lookupKey;

test('one proof (check, then prove) downloads each file of its circuit once', async () => {
  const host = fakeHost();
  const lookup = lookupKey(provider(host));
  const atCheck = await lookup('transfer');
  const atProve = await lookup('transfer');
  assert.equal(atCheck!.proverKey.length, 3 * MiB);
  assert.equal(atProve!.proverKey, atCheck!.proverKey, 'the same bytes, not a second copy');
  assert.equal(host.count('keys/transfer.prover'), 1);
  assert.equal(host.count('keys/transfer.verifier'), 1);
  assert.equal(host.count('zkir/transfer.bzkir'), 1);
  assert.equal(host.count('compiler/contract-manifest.json'), 1);
});

test('the files of one circuit asked for at once (as the registry asks) are downloaded once', async () => {
  const host = fakeHost();
  const zk = provider(host);
  await Promise.all([zk.getProverKey('transfer'), zk.getProverKey('transfer'), zk.getVerifierKey('transfer'), zk.getZKIR('transfer'), zk.get('transfer')]);
  assert.equal(host.count('keys/transfer.prover'), 1);
  assert.equal(host.count('keys/transfer.verifier'), 1);
  assert.equal(host.count('zkir/transfer.bzkir'), 1);
});

test('a second proof of the same circuit downloads nothing; a different circuit downloads its own and replaces it', async () => {
  const host = fakeHost();
  const lookup = lookupKey(provider(host));
  await lookup('transfer');
  await lookup('transfer');
  await lookup('transfer');
  await lookup('transfer');
  assert.equal(host.count('keys/transfer.prover'), 1, 'two proofs of transfer: one download');
  await lookup('mint');
  await lookup('mint');
  assert.equal(host.count('keys/mint.prover'), 1);
  await lookup('transfer');
  assert.equal(host.count('keys/transfer.prover'), 2, 'mint replaced transfer: one circuit is kept');
});

test('a protocol circuit, which the page host does not serve, leaves the kept circuit alone', async () => {
  const host = fakeHost();
  const lookup = lookupKey(provider(host));
  await lookup('transfer');
  assert.equal(await lookup('midnight/zswap/spend'), undefined, 'the proof server has it');
  await lookup('transfer');
  assert.equal(host.count('keys/transfer.prover'), 1);
  assert.equal(host.requests.size, 4, 'nothing was requested for the protocol circuit');
});

test('a failed or tampered file is not kept: the next proof downloads it again, and the manifest check still applies', async () => {
  const tampered = new Map(FILES);
  tampered.set('keys/transfer.prover', filled(3 * MiB, 9));
  const host = fakeHost(tampered);
  const zk = provider(host);
  await assert.rejects(zk.getProverKey('transfer'), /integrity/i);
  await assert.rejects(zk.getProverKey('transfer'), /integrity/i);
  assert.equal(host.count('keys/transfer.prover'), 2);
  const missing = fakeHost(new Map([...FILES].filter(([p]) => p !== 'keys/mint.prover')));
  const zk2 = provider(missing);
  await assert.rejects(zk2.getProverKey('mint'), /404/);
  await assert.rejects(zk2.getProverKey('mint'), /404/);
  assert.equal(missing.count('keys/mint.prover'), 2);
});

test('a prover key\'s log line shows "N / T MiB · R MiB/s" while it arrives and ends only after the last byte', async () => {
  const bytes = filled(3 * MiB, 7);
  let t = 0;
  const e = recordedEntry();
  const hooks: string[] = [];
  const res = await countedDownload(
    async () => new Response(chunked(bytes), { headers: { 'content-length': String(bytes.length) } }),
    e.entry,
    { started: () => hooks.push('started'), ended: () => hooks.push('ended') },
    () => t,
  );
  assert.deepEqual(hooks, ['started']);
  assert.deepEqual(e.shown, ['0 / 3 MiB'], 'shown at the headers');
  const reader = res.body!.getReader();
  let received = 0;
  for (;;) {
    t += PROGRESS_EVERY_MS / 2 + 50;
    assert.equal(e.done(), undefined, `not done after ${received} bytes`);
    const r = await reader.read();
    if (r.done) break;
    received += r.value.length;
  }
  assert.equal(received, bytes.length);
  assert.deepEqual(e.shown, ['0 / 3 MiB', '2 / 3 MiB · 3.3 MiB/s'], 'throttled: at most one line per PROGRESS_EVERY_MS; 2 MiB in 0.6 s');
  assert.deepEqual(e.fractions, [0, 2 / 3], 'the fraction for the line at the top of the page');
  assert.match(e.done()!, /^200 · 3 MiB in 1\.2 s$/);
  assert.deepEqual(hooks, ['started', 'ended']);
  assert.equal(e.failed(), undefined);
});

test('a cut body, a refused request and a network error fail the line', async () => {
  const bytes = filled(3 * MiB, 7);
  const cut = recordedEntry();
  const hooks: string[] = [];
  const res = await countedDownload(async () => new Response(chunked(bytes, 2 * MiB), { headers: { 'content-length': String(bytes.length) } }), cut.entry, { ended: () => hooks.push('ended') });
  await assert.rejects(res.arrayBuffer(), /ended after 2097152 of 3145728 bytes/);
  assert.equal(cut.done(), undefined);
  assert.match(cut.failed()!, /ended after 2097152 of 3145728 bytes/);
  assert.deepEqual(hooks, ['ended']);

  const refused = recordedEntry();
  const answer = await countedDownload(async () => new Response('no', { status: 503, statusText: 'Service Unavailable' }), refused.entry);
  assert.equal(answer.status, 503, 'the provider reports the status');
  assert.equal(refused.failed(), '503 Service Unavailable');

  const down = recordedEntry();
  await assert.rejects(countedDownload(async () => Promise.reject(new TypeError('fetch failed')), down.entry), /fetch failed/);
  assert.equal(down.failed(), 'fetch failed');
});

test('the page provider logs each prover-key download and no download of a kept key', async () => {
  const host = fakeHost();
  const entries: (ReturnType<typeof recordedEntry> & { what: string })[] = [];
  const lookup = lookupKey(provider(host, entries));
  await lookup('transfer');
  await lookup('transfer');
  await lookup('mint');
  assert.deepEqual(entries.map((e) => e.what), ['page host · GET keys/transfer.prover', 'page host · GET keys/mint.prover'], 'two downloads: transfer, then mint');
  assert.match(entries[0]!.done()!, /^200 · 3 MiB in [0-9.]+ s$/);
  assert.match(entries[1]!.done()!, /^200 · 2 MiB in [0-9.]+ s$/);
});

test('the proof\'s step is told when a prover-key download begins and ends, and only for a download', async () => {
  const host = fakeHost();
  const told: string[] = [];
  const zk = hostZkConfigProvider(BASE, sha256(MANIFEST), {
    fetch: host.fetch,
    log: () => recordedEntry().entry,
    hooks: () => ({ started: () => told.push('downloading the proving key'), ended: () => told.push('proving') }),
  });
  const lookup = lookupKey(zk);
  await lookup('transfer');
  await lookup('transfer');
  assert.deepEqual(told, ['downloading the proving key', 'proving'], 'once: the second lookup downloads nothing');
});
