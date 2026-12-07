// Circuit files kept in the browser's storage across reloads (key-store.ts, zk-fetch.ts, prover-keys.ts), with a fake
// Cache Storage and quota and a fetch that counts each file's requests: a stored key is used after a reload (a new
// provider) with no download; another build's files are not used and its cache is deleted at start; with room for two
// keys a third drops the least recently used; a key larger than the whole quota is kept in memory only; a cut download
// stores nothing; a stored file that fails its check is dropped and downloaded again; Clear empties the store; without
// Cache Storage the page keeps keys in memory only.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { httpClientProvingProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';

import { CACHE_PREFIX, cacheName, KeyStore, type StorageParts } from '../../src/key-store.ts';
import type { LogEntry } from '../../src/log.ts';
import { hostZkConfigProvider, type OneCircuitZkConfigProvider } from '../../src/prover-keys.ts';

const MiB = 2 ** 20;
const BASE = 'http://page-host.test/zk/cft';
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const filled = (size: number, byte: number) => new Uint8Array(size).fill(byte);

/** One build's files (three circuits) and its manifest. */
function build(seed: number) {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const [i, [circuit, size]] of ([['transfer', 3 * MiB], ['mint', 2 * MiB], ['sweep', 2 * MiB]] as const).entries()) {
    files.set(`keys/${circuit}.prover`, filled(size, seed + i));
    files.set(`keys/${circuit}.verifier`, filled(1000, seed + i + 10));
    files.set(`zkir/${circuit}.bzkir`, filled(1000, seed + i + 20));
  }
  const root: Record<string, Record<string, unknown> | string> = { 'manifest-version': '1' };
  for (const [path, bytes] of files) {
    const [dir, name] = path.split('/') as [string, string];
    const d = (root[dir] ??= { type: 'directory' }) as Record<string, unknown>;
    d[name] = { type: 'file', size: bytes.length, hash: sha256(bytes) };
  }
  const manifest = new TextEncoder().encode(JSON.stringify(root));
  return { files, manifest, hash: sha256(manifest) };
}
const BUILD = build(1);

/** The page host: serves a build's files and counts each path's requests; `cut` sends only part of a file. */
function fakeHost(b = BUILD, cut: string[] = []) {
  const requests = new Map<string, number>();
  const fetch = async (url: string): Promise<Response> => {
    const path = new URL(url).pathname.replace(/^\/zk\/cft\//, '');
    requests.set(path, (requests.get(path) ?? 0) + 1);
    const bytes = path === 'compiler/contract-manifest.json' ? b.manifest : b.files.get(path);
    if (!bytes) return new Response('not found', { status: 404, statusText: 'Not Found' });
    const sent = cut.includes(path) ? bytes.slice(0, bytes.length - MiB) : bytes;
    return new Response(new Blob([sent]).stream(), { headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) } });
  };
  return { fetch, count: (path: string) => requests.get(path) ?? 0 };
}

/** Cache Storage in memory, with the bytes it holds for the quota. */
class FakeCaches {
  readonly stores = new Map<string, Map<string, { bytes: Uint8Array; headers: Headers }>>();
  async open(name: string) {
    let m = this.stores.get(name);
    if (!m) this.stores.set(name, (m = new Map()));
    const store = m;
    return {
      match: async (req: string) => {
        const e = store.get(req);
        return e ? new Response(e.bytes.slice(), { headers: e.headers }) : undefined;
      },
      put: async (req: string, res: Response) => {
        const bytes = new Uint8Array(await res.arrayBuffer());
        store.set(req, { bytes, headers: res.headers });
      },
      delete: async (req: string) => store.delete(req),
    };
  }
  async keys() {
    return [...this.stores.keys()];
  }
  async delete(name: string) {
    return this.stores.delete(name);
  }
  usage() {
    return [...this.stores.values()].reduce((n, m) => n + [...m.values()].reduce((k, e) => k + e.bytes.length, 0), 0);
  }
  holds(name: string, path: string) {
    return this.stores.get(name)?.has(`https://zk.invalid/${path}`) ?? false;
  }
}

/** The browser parts for a KeyStore: the fake caches, a quota, a clock that moves on each use. */
function parts(caches: FakeCaches | undefined, quota = 1000 * MiB) {
  let t = 0;
  let record: string | null = null;
  let persisted = false;
  const calls = { persist: 0 };
  const p: StorageParts = {
    caches: caches as unknown as CacheStorage | undefined,
    estimate: async () => ({ usage: caches?.usage() ?? 0, quota }),
    persist: async () => {
      calls.persist++;
      persisted = true;
      return true;
    },
    persisted: async () => persisted,
    record: { get: () => record, set: (text) => void (record = text) },
    now: () => ++t,
  };
  return { parts: p, calls };
}

/** Log lines as the page would show them. */
function recorder() {
  const lines: { what: string; result?: string }[] = [];
  const log = (what: string): LogEntry => {
    const line: (typeof lines)[number] = { what };
    lines.push(line);
    return { progress: () => {}, done: (r) => void (line.result = r), fail: (m) => void (line.result = `failed: ${m}`) };
  };
  return { lines, log };
}

/** A page load's provider over `host`, with `store`. */
const provider = (host: ReturnType<typeof fakeHost>, store: KeyStore, log = recorder().log, b = BUILD) =>
  hostZkConfigProvider(BASE, b.hash, { fetch: host.fetch, store, log });

/** What the proof server's `/check` and `/prove` each look up for a circuit. */
const lookup = (zk: OneCircuitZkConfigProvider, circuit: string) =>
  (httpClientProvingProvider('http://proof-server.test', zk) as unknown as { lookupKey(l: string): Promise<{ proverKey: Uint8Array } | undefined> }).lookupKey(circuit);

/** Waits until the store's writes behind the downloads have ended. */
async function settled(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
}

test('a stored key is used after a reload with no download, and its log line says so', async () => {
  const caches = new FakeCaches();
  const { parts: p, calls } = parts(caches);
  const host = fakeHost();
  const first = recorder();
  await lookup(provider(host, new KeyStore(p), first.log), 'transfer');
  await settled();
  assert.equal(host.count('keys/transfer.prover'), 1);
  assert.ok(caches.holds(cacheName(BUILD.hash), 'keys/transfer.prover'));
  assert.deepEqual(first.lines.map((l) => l.what), ['page host · GET keys/transfer.prover', 'browser storage · PUT keys/transfer.prover']);
  assert.equal(first.lines[1]!.result, 'stored · 3 MiB · persistent: yes');
  assert.equal(calls.persist, 1, 'asked to persist on the first store');

  const reload = recorder();
  const key = await lookup(provider(host, new KeyStore(p), reload.log), 'transfer');
  assert.equal(key!.proverKey.length, 3 * MiB);
  assert.equal(host.count('keys/transfer.prover'), 1, 'no second download');
  assert.equal(host.count('keys/transfer.verifier'), 1);
  assert.equal(host.count('zkir/transfer.bzkir'), 1);
  assert.equal(host.count('compiler/contract-manifest.json'), 2, 'the manifest is read from the host on each load, and checks the stored files');
  assert.deepEqual(reload.lines, [{ what: 'browser storage · GET keys/transfer.prover', result: 'from browser storage · 3 MiB' }]);
});

test('another build does not use the stored files, and the old build\'s cache is deleted at start', async () => {
  const caches = new FakeCaches();
  const { parts: p } = parts(caches);
  await lookup(provider(fakeHost(), new KeyStore(p)), 'transfer');
  await settled();
  const next = build(50);
  const host = fakeHost(next);
  const store = new KeyStore(p);
  assert.deepEqual(await store.pruneBuilds([next.hash]), [cacheName(BUILD.hash)]);
  assert.deepEqual(await caches.keys(), []);
  await lookup(provider(host, store, recorder().log, next), 'transfer');
  assert.equal(host.count('keys/transfer.prover'), 1, 'downloaded for the new build');
  await settled();
  assert.deepEqual(await caches.keys(), [cacheName(next.hash)]);
});

test('with room for two keys, storing a third drops the least recently used', async () => {
  const caches = new FakeCaches();
  // transfer (3 MiB) and mint (2 MiB) with their small files fit; sweep (2 MiB) then needs mint's room.
  const { parts: p } = parts(caches, 5 * MiB + 8000);
  const host = fakeHost();
  await lookup(provider(host, new KeyStore(p)), 'transfer');
  await settled();
  await lookup(provider(host, new KeyStore(p)), 'mint');
  await settled();
  // transfer is used again after mint (a reload, then a proof of transfer): mint is now the least recently used.
  await lookup(provider(host, new KeyStore(p)), 'transfer');
  assert.equal(host.count('keys/transfer.prover'), 1);
  const log = recorder();
  await lookup(provider(host, new KeyStore(p), log.log), 'sweep');
  await settled();
  const name = cacheName(BUILD.hash);
  assert.ok(caches.holds(name, 'keys/transfer.prover'), 'transfer kept');
  assert.ok(caches.holds(name, 'keys/sweep.prover'), 'sweep stored');
  assert.ok(!caches.holds(name, 'keys/mint.prover'), 'mint dropped');
  assert.match(log.lines.at(-1)!.result!, /^stored · 2 MiB · dropped .*keys\/mint\.prover/);
  assert.ok(caches.usage() <= 5 * MiB + 8000);
});

test('a key larger than the whole quota is kept in memory only, and nothing is dropped for it', async () => {
  const caches = new FakeCaches();
  const { parts: p } = parts(caches, 2.5 * MiB);
  const host = fakeHost();
  await lookup(provider(host, new KeyStore(p)), 'mint');
  await settled();
  const log = recorder();
  const zk = provider(host, new KeyStore(p), log.log);
  const key = await lookup(zk, 'transfer');
  assert.equal(key!.proverKey.length, 3 * MiB, 'the proof gets its key');
  await settled();
  assert.equal(log.lines.at(-1)!.what, 'browser storage · PUT keys/transfer.prover');
  assert.match(log.lines.at(-1)!.result!, /^kept in memory only: 3 MiB do not fit in the browser's storage \(\d+ MiB free\)$/);
  assert.ok(!caches.holds(cacheName(BUILD.hash), 'keys/transfer.prover'));
  assert.ok(caches.holds(cacheName(BUILD.hash), 'keys/mint.prover'), 'mint was not dropped for a key that could never fit');
  await lookup(zk, 'transfer');
  assert.equal(host.count('keys/transfer.prover'), 1, 'kept in memory for the next proof');
});

test('a cut download stores nothing', async () => {
  const caches = new FakeCaches();
  const { parts: p } = parts(caches);
  const host = fakeHost(BUILD, ['keys/transfer.prover']);
  const store = new KeyStore(p);
  await assert.rejects(lookup(provider(host, store), 'transfer'));
  await settled();
  assert.ok(!caches.holds(cacheName(BUILD.hash), 'keys/transfer.prover'));
  assert.equal((await store.summary()).files, 0, 'nothing: the provider stops at the failed prover key');
});

test('a stored file that fails its check is dropped, and the next proof downloads it again', async () => {
  const caches = new FakeCaches();
  const { parts: p } = parts(caches);
  const host = fakeHost();
  await lookup(provider(host, new KeyStore(p)), 'transfer');
  await settled();
  const cache = await caches.open(cacheName(BUILD.hash));
  await cache.put('https://zk.invalid/keys/transfer.prover', new Response(filled(3 * MiB, 99), { headers: { 'content-length': String(3 * MiB) } }));
  await assert.rejects(lookup(provider(host, new KeyStore(p)), 'transfer'), /integrity/i);
  await settled();
  assert.ok(!caches.holds(cacheName(BUILD.hash), 'keys/transfer.prover'), 'dropped');
  const key = await lookup(provider(host, new KeyStore(p)), 'transfer');
  assert.equal(key!.proverKey[0], 1, 'the host\'s file');
  assert.equal(host.count('keys/transfer.prover'), 2);
});

test('the summary counts the stored files against the quota, and Clear empties the store', async () => {
  const caches = new FakeCaches();
  const { parts: p } = parts(caches, 100 * MiB);
  const store = new KeyStore(p);
  await lookup(provider(fakeHost(), store), 'transfer');
  await settled();
  const s = await store.summary();
  assert.deepEqual({ ...s, available: undefined }, { stored: true, files: 3, bytes: 3 * MiB + 2000, available: undefined, persistent: true });
  assert.equal(s.available, 100 * MiB - (3 * MiB + 2000));
  await caches.open('another-page-cache');
  await store.clear();
  assert.deepEqual(await caches.keys(), ['another-page-cache'], 'only this page\'s caches');
  assert.equal((await store.summary()).files, 0);
  assert.ok((await caches.keys()).every((n) => !n.startsWith(CACHE_PREFIX)));
});

test('without Cache Storage the page keeps keys in memory only, as before', async () => {
  const { parts: p, calls } = parts(undefined);
  const host = fakeHost();
  const store = new KeyStore(p);
  assert.equal(store.usable, false);
  const log = recorder();
  await lookup(provider(host, store, log.log), 'transfer');
  await lookup(provider(host, store), 'transfer');
  assert.equal(host.count('keys/transfer.prover'), 2, 'a reload downloads again');
  assert.deepEqual(log.lines.map((l) => l.what), ['page host · GET keys/transfer.prover'], 'no storage line');
  assert.equal(calls.persist, 0);
  assert.deepEqual(await store.summary(), { stored: false, files: 0, bytes: 0, available: 1000 * MiB, persistent: false });
});
