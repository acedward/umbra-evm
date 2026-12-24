// The page host against stand-in upstreams: static files, circuit files, the indexer forward (HTTP and WebSocket)
// with the key added upstream only, the UmbraDB holdings forward, the refusals, and the site's values for the page's
// settings.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { ConfigError, loadConfig, type HostConfig } from '../src/config.ts';
import { createPageHost, listen, type PageHost } from '../src/server.ts';

const KEY = 'standinProjectKey0123456789';
const root = mkdtempSync(join(tmpdir(), 'page-host-test-'));
const dist = join(root, 'dist');
const passport = join(root, 'passport');
const circuits = join(passport, 'contract', 'contracts', 'managed', 'account');
const cft = join(root, 'cft');
const cftCircuits = join(cft, 'contract', 'managed');

interface Seen { method: string; url: string; headers: IncomingMessage['headers']; body: string }
const seenHttp: Seen[] = [];
const seenWs: Seen[] = [];
let upstream: Server;
let upstreamPort = 0;
let host: PageHost;
let logLines: string[] = [];
/** An UmbraDB for the settings that name none: the host needs one. */
const UMBRA = { PAGE_HOST_UMBRADB_URL: 'https://umbradb.example' };

/** A stand-in indexer: answers GraphQL POSTs and echoes WebSocket text frames (unmasked, as a server sends). */
function startUpstream(): Promise<void> {
  upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seenHttp.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (req.url!.includes('fail=1')) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end('{"errors":[{"message":"busy"}]}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'a=b' });
      res.end(JSON.stringify({ data: { echo: Buffer.concat(chunks).toString() } }));
    });
  });
  upstream.on('upgrade', (req: IncomingMessage, socket: Socket) => {
    seenWs.push({ method: req.method!, url: req.url!, headers: req.headers, body: '' });
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    const proto = req.headers['sec-websocket-protocol'] ? `Sec-WebSocket-Protocol: ${String(req.headers['sec-websocket-protocol']).split(',')[0]!.trim()}\r\n` : '';
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${proto}\r\n`);
    socket.on('data', (frame: Buffer) => {
      // Small masked client text frames only: FIN+opcode, mask bit + length < 126, 4-byte mask, payload.
      const opcode = frame[0]! & 0x0f;
      if (opcode === 8) return socket.end();
      const len = frame[1]! & 0x7f;
      const mask = frame.subarray(2, 6);
      const payload = Buffer.from(frame.subarray(6, 6 + len).map((b, i) => b ^ mask[i % 4]!));
      const reply = Buffer.from(`echo:${payload.toString()}`);
      socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
    });
  });
  return new Promise((resolve) => upstream.listen(0, '127.0.0.1', () => {
    upstreamPort = (upstream.address() as AddressInfo).port;
    resolve();
  }));
}

function config(): HostConfig {
  return loadConfig({
    PASSPORT_DIR: passport,
    CFT_DIR: cft,
    PAGE_HOST_PORT: '0',
    PAGE_HOST_DIST: dist,
    PAGE_HOST_INDEXER_HTTP: `http://127.0.0.1:${upstreamPort}/api/v0`,
    PAGE_HOST_BLOCKFROST_PROJECT_ID: KEY,
    PAGE_HOST_UMBRADB_URL: `http://127.0.0.1:${upstreamPort}/preview/`,
  });
}

before(async () => {
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>page</title>');
  writeFileSync(join(dist, 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(dist, 'assets', 'm.wasm'), Buffer.from([0, 97, 115, 109]));
  writeFileSync(join(root, 'outside.txt'), 'outside');
  for (const d of ['keys', 'zkir', 'compiler', 'contract']) mkdirSync(join(circuits, d), { recursive: true });
  writeFileSync(join(circuits, 'keys', 'withdraw_shielded_with_evm_k256.prover'), Buffer.alloc(4096, 7));
  writeFileSync(join(circuits, 'keys', 'withdraw_shielded_with_evm_k256.verifier'), Buffer.alloc(16, 8));
  writeFileSync(join(circuits, 'zkir', 'withdraw_shielded_with_evm_k256.bzkir'), Buffer.alloc(32, 9));
  writeFileSync(join(circuits, 'compiler', 'contract-manifest.json'), '{}');
  writeFileSync(join(circuits, 'contract', 'index.js'), 'secret source');
  for (const d of ['keys', 'zkir', 'compiler', 'contract']) mkdirSync(join(cftCircuits, d), { recursive: true });
  writeFileSync(join(cftCircuits, 'keys', 'transfer.prover'), Buffer.alloc(2048, 5));
  writeFileSync(join(cftCircuits, 'keys', 'transfer.verifier'), Buffer.alloc(16, 6));
  writeFileSync(join(cftCircuits, 'zkir', 'transfer.bzkir'), Buffer.alloc(32, 4));
  writeFileSync(join(cftCircuits, 'compiler', 'contract-manifest.json'), '{"cft":true}');
  writeFileSync(join(cftCircuits, 'contract', 'index.js'), 'token source');
  await startUpstream();
  host = createPageHost(config(), (l) => logLines.push(l));
  await listen(host, config());
});

after(async () => {
  await host.close();
  await new Promise<void>((r) => upstream.close(() => r()));
  upstream.closeAllConnections();
  rmSync(root, { recursive: true, force: true });
});

function get(path: string, headers: Record<string, string> = {}): Promise<{ status: number; type: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request(`${host.origin()}${path}`, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, type: String(res.headers['content-type']), body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

function rawPath(path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: new URL(host.origin()).port, path, method: 'GET' }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on('error', reject);
    req.end();
  });
}

test('settings: loopback only, no key in upstream URLs, key from an env file, ws URL derived', () => {
  assert.throws(() => loadConfig({ PASSPORT_DIR: passport, PAGE_HOST_ADDRESS: '0.0.0.0' }), ConfigError);
  assert.throws(() => loadConfig({ PASSPORT_DIR: passport, PAGE_HOST_INDEXER_HTTP: 'https://x.example/api?project_id=abc' }), ConfigError);
  assert.throws(() => loadConfig({}), /PASSPORT_DIR/);
  const envFile = join(root, 'secrets.env');
  writeFileSync(envFile, `# comment\nOTHER=1\nexport PAGE_HOST_BLOCKFROST_PROJECT_ID="${KEY}"\n`);
  const c = loadConfig({ PASSPORT_DIR: passport, ...UMBRA, PAGE_HOST_SECRETS_ENV_FILE: envFile });
  assert.equal(c.projectId, KEY);
  assert.equal(c.indexerHttp.href, 'https://midnight-preprod.blockfrost.io/api/v0');
  assert.equal(c.indexerWs.href, 'wss://midnight-preprod.blockfrost.io/api/v0/ws');
  assert.equal(c.address, '127.0.0.1');
  try {
    loadConfig({ PASSPORT_DIR: passport, ...UMBRA, PAGE_HOST_BLOCKFROST_PROJECT_ID: 'bad key!' });
    assert.fail('a malformed key is refused');
  } catch (e) {
    assert.ok(!String((e as Error).message).includes('bad key!'), 'the error does not echo the key');
  }
});

test('serves the page and its assets with their types', async () => {
  const index = await get('/');
  assert.equal(index.status, 200);
  assert.match(index.type, /text\/html/);
  assert.equal((await get('/assets/app.js')).type, 'text/javascript; charset=utf-8');
  assert.equal((await get('/assets/m.wasm')).type, 'application/wasm');
  assert.equal((await get('/missing.js')).status, 404);
  // A file beside dist/ is never served, however the path climbs.
  for (const path of ['/%2e%2e/outside.txt', '/assets/..%2f..%2foutside.txt', '/..%5coutside.txt', '/%2e%2e%2foutside.txt']) {
    assert.ok([400, 404].includes(await rawPath(path)), path);
  }
});

test('serves only the circuit files the zk-config provider asks for', async () => {
  const prover = await get('/zk/account/keys/withdraw_shielded_with_evm_k256.prover');
  assert.equal(prover.status, 200);
  assert.equal(prover.body.length, 4096);
  assert.equal(prover.type, 'application/octet-stream');
  assert.equal((await get('/zk/account/keys/withdraw_shielded_with_evm_k256.verifier')).status, 200);
  assert.equal((await get('/zk/account/zkir/withdraw_shielded_with_evm_k256.bzkir')).status, 200);
  assert.equal((await get('/zk/account/compiler/contract-manifest.json')).status, 200);
  assert.equal((await get('/zk/account/compiler/contract-info.json')).status, 404);
  assert.equal((await get('/zk/account/contract/index.js')).status, 404);
  assert.equal((await get('/zk/account/keys/x.txt')).status, 404);
  assert.equal((await get('/zk/account/keys/../contract/index.js')).status, 404);
  assert.ok(host.counts.zkFiles >= 4);
});

test('serves the UmbraCft build\'s circuit files under /zk/cft/, and none without CFT_DIR', async () => {
  const prover = await get('/zk/cft/keys/transfer.prover');
  assert.equal(prover.status, 200);
  assert.equal(prover.body.length, 2048);
  assert.equal((await get('/zk/cft/keys/transfer.verifier')).status, 200);
  assert.equal((await get('/zk/cft/zkir/transfer.bzkir')).status, 200);
  assert.equal((await get('/zk/cft/compiler/contract-manifest.json')).body.toString(), '{"cft":true}');
  assert.equal((await get('/zk/cft/contract/index.js')).status, 404);
  assert.equal((await get('/zk/cft/keys/withdraw_shielded_with_evm_k256.prover')).status, 404, 'no Passport file under /zk/cft/');
  assert.equal((await get('/zk/account/keys/transfer.prover')).status, 404, 'no token file under /zk/account/');
  assert.equal((await get('/zk/other/keys/transfer.prover')).status, 404);

  const without = loadConfig({ PASSPORT_DIR: passport, ...UMBRA, PAGE_HOST_PORT: '0', PAGE_HOST_DIST: dist });
  assert.equal(without.cftCircuitDir, undefined);
  const bare = createPageHost(without, () => {});
  await listen(bare, without);
  try {
    const res = await fetch(`${bare.origin()}/zk/cft/keys/transfer.prover`);
    assert.equal(res.status, 404);
    assert.equal((await fetch(`${bare.origin()}/zk/account/compiler/contract-manifest.json`)).status, 200);
  } finally {
    await bare.close();
  }
});

test('forwards indexer POSTs with the key added upstream only', async () => {
  const before = host.counts.indexerHttp;
  const query = JSON.stringify({ query: '{ block { height } }' });
  const res = await fetch(`${host.origin()}/indexer?project_id=fromthepage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: host.origin() },
    body: query,
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { data: { echo: query } });
  const seen = seenHttp.at(-1)!;
  assert.equal(seen.url, `/api/v0?project_id=${KEY}`);
  assert.equal(seen.body, query);
  assert.equal(seen.headers.origin, undefined, 'the browser origin is not forwarded');
  assert.equal(host.counts.indexerHttp, before + 1);
  const status = await (await fetch(`${host.origin()}/host/status`)).text();
  assert.ok(!status.includes(KEY), 'the status never shows the key');
  assert.equal(JSON.parse(status).projectIdSet, true);
  assert.ok(!logLines.join('\n').includes(KEY), 'the log never shows the key');
});

test('passes upstream failures through and counts them', async () => {
  const failed = host.counts.indexerFailed;
  const res = await fetch(`${host.origin()}/indexer?fail=1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 503);
  assert.ok(!(await res.text()).includes(KEY));
  assert.equal(host.counts.indexerFailed, failed + 1);
});

test('refuses cross-origin, non-JSON, foreign-host and oversized indexer requests', async () => {
  const n = seenHttp.length;
  const cross = await fetch(`${host.origin()}/indexer`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' });
  assert.equal(cross.status, 403);
  const plain = await fetch(`${host.origin()}/indexer`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(plain.status, 415);
  const big = await fetch(`${host.origin()}/indexer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(1024 * 1024 + 1) }).catch(() => undefined);
  assert.ok(big === undefined || big.status === 413);
  assert.equal((await get('/', { host: `evil.example:${new URL(host.origin()).port}` })).status, 421);
  assert.equal(seenHttp.length, n, 'nothing reached the upstream');
});

test('forwards UmbraDB\'s holdings routes under its base path, and logs no body', async () => {
  const before = host.counts.umbradb;
  const sources = await fetch(`${host.origin()}/umbradb/holdings/sources`, { headers: { origin: host.origin() } });
  assert.equal(sources.status, 200);
  assert.equal(seenHttp.at(-1)!.url, '/preview/holdings/sources');
  assert.equal(seenHttp.at(-1)!.method, 'GET');
  const secret = JSON.stringify({ credentials: [{ source: 'passport', credential: { contract: `0x${'ab'.repeat(32)}`, key: `0x${'cd'.repeat(32)}` } }] });
  const open = await fetch(`${host.origin()}/umbradb/holdings/sessions/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: host.origin() },
    body: secret,
  });
  assert.equal(open.status, 200);
  assert.deepEqual(await open.json(), { data: { echo: secret } });
  const seen = seenHttp.at(-1)!;
  assert.equal(seen.url, '/preview/holdings/sessions/open');
  assert.equal(seen.body, secret);
  assert.equal(seen.headers.origin, undefined, 'the browser origin is not forwarded');
  assert.equal(host.counts.umbradb, before + 2);
  assert.ok(!logLines.join('\n').includes('cd'.repeat(32)), 'the log never shows a credential');
  const status = JSON.parse(await (await fetch(`${host.origin()}/host/status`)).text());
  assert.equal(status.umbradbUpstream, `http://127.0.0.1:${upstreamPort}/preview`);
});

test('forwards the holdings read (the area\'s root), the session close, and holdings-evm-rpc\'s bind and tokens routes, which carry the session token in their bodies', async () => {
  for (const [route, body] of [
    ['/holdings', JSON.stringify({ token: 's'.repeat(40) })],
    ['/holdings/sessions/close', JSON.stringify({ token: 's'.repeat(40) })],
    ['/evm-rpc/bind', JSON.stringify({ token: 's'.repeat(40), address: `0x${'84'.repeat(20)}` })],
    ['/evm-rpc/tokens', JSON.stringify({ token: 's'.repeat(40) })],
  ] as const) {
    const res = await fetch(`${host.origin()}/umbradb${route}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: host.origin() }, body });
    assert.equal(res.status, 200);
    assert.equal(seenHttp.at(-1)!.url, `/preview${route}`);
    assert.equal(seenHttp.at(-1)!.method, 'POST');
    assert.equal(seenHttp.at(-1)!.body, body);
  }
  assert.ok(!logLines.join('\n').includes('s'.repeat(40)), 'the log never shows a session token');
});

test('refuses other UmbraDB paths, wrong methods and cross-origin requests before contacting UmbraDB', async () => {
  const n = seenHttp.length;
  const post = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${host.origin()}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
  assert.equal((await post('/umbradb/admin/status')).status, 404);
  assert.equal((await post('/umbradb/holdings/sessions/../../admin/status')).status, 404);
  assert.equal((await post('/umbradb/holdings/sources')).status, 405);
  // The holdings read is the area's root: UmbraDB answers 404 to a trailing slash and to /holdings/holdings.
  for (const path of ['/umbradb/holdings/', '/umbradb/holdings/holdings', '/umbradb/', '/umbradb/holdings/sessions', '/umbradb/evm-rpc']) {
    assert.equal((await post(path)).status, 404, path);
  }
  // The paths UmbraDB served before its routes were named by area, and a new area with the old `/v1` (the last one).
  for (const path of [
    '/umbradb/holdings-rest-api/v1/sessions/open',
    '/umbradb/holdings-rest-api/v1/holdings',
    '/umbradb/holdings-rest-api/v1/sessions/close',
    '/umbradb/holdings-evm-rpc/v1/bind',
    '/umbradb/holdings-evm-rpc/v1/tokens',
    '/umbradb/holdings/v1/sessions/open',
  ]) {
    assert.equal((await post(path)).status, 404, path);
  }
  assert.equal((await fetch(`${host.origin()}/umbradb/holdings-rest-api/v1/sources`)).status, 404);
  // The wallet reaches the JSON-RPC itself: the host forwards no session's RPC.
  assert.equal((await post(`/umbradb/evm-rpc/rpc/${'s'.repeat(40)}`)).status, 404);
  assert.equal((await post(`/umbradb/holdings-evm-rpc/v1/rpc/${'s'.repeat(40)}`)).status, 404);
  assert.equal((await fetch(`${host.origin()}/umbradb/evm-rpc/tokens`)).status, 405);
  assert.equal((await fetch(`${host.origin()}/umbradb/holdings`)).status, 405);
  assert.equal((await post('/umbradb/holdings', { origin: 'https://evil.example' })).status, 403);
  const plain = await fetch(`${host.origin()}/umbradb/holdings`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(plain.status, 415);
  assert.equal(seenHttp.length, n, 'nothing reached UmbraDB');
});

test('forwards UmbraDB\'s chain reads with their query, and logs no query', async () => {
  const before = host.counts.umbradb;
  const address = `0x${'ab'.repeat(32)}`;
  for (const [route, query] of [
    ['/contracts/deploy', `address=${address}`],
    ['/contracts/states', `address=${address}&since=10&limit=1000`],
    ['/chain/blocks', 'from=12&to=12&include=zswap'],
  ] as const) {
    const res = await fetch(`${host.origin()}/umbradb${route}?${query}`, { headers: { origin: host.origin() } });
    assert.equal(res.status, 200, route);
    assert.equal(seenHttp.at(-1)!.url, `/preview${route}?${query}`);
    assert.equal(seenHttp.at(-1)!.method, 'GET');
  }
  assert.equal(host.counts.umbradb, before + 3);
  assert.ok(!logLines.join('\n').includes('ab'.repeat(32)), 'the log never shows the address read');

  const n = seenHttp.length;
  assert.equal((await fetch(`${host.origin()}/umbradb/contracts/deploy?address=${address}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 405);
  assert.equal((await fetch(`${host.origin()}/umbradb/contracts/events?address=${address}`)).status, 404, 'only the routes the page reads');
  assert.equal((await fetch(`${host.origin()}/umbradb/chain/head`)).status, 404);
  assert.equal((await fetch(`${host.origin()}/umbradb/chain/blocks?from=${'1'.repeat(3000)}`)).status, 414);
  assert.equal((await fetch(`${host.origin()}/umbradb/chain/blocks?from=1`, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal(seenHttp.length, n, 'nothing else reached UmbraDB');
});

test('an UmbraDB is required: without PAGE_HOST_UMBRADB_URL or PAGE_HOST_TEE_* the host does not start', () => {
  const message = /^page host: An UmbraDB is required: set PAGE_HOST_UMBRADB_URL, or PAGE_HOST_TEE_\*/m;
  assert.throws(() => loadConfig({ PASSPORT_DIR: passport }), (e: Error) => e instanceof ConfigError && message.test(`page host: ${e.message}`));
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../src/main.ts', import.meta.url))], {
    env: { PATH: process.env.PATH, PASSPORT_DIR: passport, PAGE_HOST_PORT: '0', PAGE_HOST_DIST: dist },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(run.status, 2);
  assert.match(run.stderr, message);
  assert.equal(run.stdout, '', 'the host did not start');
});

test('joins an indexer subscription to the upstream, key added upstream only', async () => {
  const before = host.counts.indexerWs;
  const ws = new WebSocket(`${host.origin().replace('http', 'ws')}/indexer/ws`, 'graphql-transport-ws');
  const reply = await new Promise<string>((resolve, reject) => {
    ws.addEventListener('open', () => ws.send('hello'));
    ws.addEventListener('message', (e) => resolve(String(e.data)));
    ws.addEventListener('error', () => reject(new Error('socket error')));
  });
  assert.equal(reply, 'echo:hello');
  assert.equal(ws.protocol, 'graphql-transport-ws');
  ws.close();
  const seen = seenWs.at(-1)!;
  assert.equal(seen.url, `/api/v0/ws?project_id=${KEY}`);
  assert.equal(seen.headers['sec-websocket-protocol'], 'graphql-transport-ws');
  assert.equal(seen.headers.origin, undefined);
  assert.equal(host.counts.indexerWs, before + 1);
});

test('refuses a cross-origin or misplaced subscription before contacting the upstream', async () => {
  const n = seenWs.length;
  const upgrade = (path: string, origin: string) => new Promise<number>((resolve, reject) => {
    const req = request(`${host.origin()}${path}`, {
      headers: {
        connection: 'Upgrade', upgrade: 'websocket', origin,
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13',
      },
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on('upgrade', () => resolve(101));
    req.on('error', reject);
    req.end();
  });
  assert.equal(await upgrade('/indexer/ws', 'https://evil.example'), 403);
  assert.equal(await upgrade('/elsewhere', host.origin()), 404);
  assert.equal(seenWs.length, n);
});

/** A host with `env` added to the minimal settings (an UmbraDB unless `env` names a TEE one); `work` gets its origin. */
async function withHost(env: Record<string, string>, work: (origin: string) => Promise<void>): Promise<void> {
  const umbra = Object.keys(env).some((k) => k.startsWith('PAGE_HOST_TEE_')) ? {} : UMBRA;
  const c = loadConfig({ PASSPORT_DIR: passport, PAGE_HOST_PORT: '0', PAGE_HOST_DIST: dist, ...umbra, ...env });
  const h = createPageHost(c, () => {});
  await listen(h, c);
  try {
    await work(h.origin());
  } finally {
    await h.close();
  }
}

/** One request to `origin` with any headers (fetch cannot set Host): its status. */
function statusOf(origin: string, path: string, method: string, headers: Record<string, string>, body = ''): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(`${origin}${path}`, { method, headers }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('behind a proxy: the public origin\'s Host and Origin are the host\'s own; another name or origin is still refused', async () => {
  const env = { PAGE_HOST_INDEXER_HTTP: `http://127.0.0.1:${upstreamPort}/api/v0`, PAGE_HOST_PUBLIC_ORIGIN: 'https://evm-demo.example/' };
  await withHost(env, async (origin) => {
    const json = { 'content-type': 'application/json' };
    const pub = { host: 'evm-demo.example' };
    const n = seenHttp.length;
    assert.equal(await statusOf(origin, '/', 'GET', pub), 200, 'the page, by its public name');
    assert.equal(await statusOf(origin, '/indexer', 'POST', { ...json, ...pub, origin: 'https://evm-demo.example' }, '{}'), 200);
    assert.equal(seenHttp.length, n + 1, 'the indexer request reached the upstream');
    assert.equal(await statusOf(origin, '/indexer', 'POST', { ...json, ...pub, origin: 'http://evm-demo.example' }, '{}'), 403, 'not over http');
    assert.equal(await statusOf(origin, '/indexer', 'POST', { ...json, ...pub, origin: 'https://evil.example' }, '{}'), 403);
    assert.equal(await statusOf(origin, '/indexer', 'POST', { ...json, ...pub, origin }, '{}'), 403, 'the loopback origin with the public Host');
    assert.equal(await statusOf(origin, '/', 'GET', { host: 'evil.example' }), 421);
    assert.equal(await statusOf(origin, '/', 'GET', { host: 'evm-demo.example:8443' }), 421, 'another port is another host');
    // The loopback name still works, with its own origin.
    assert.equal(await statusOf(origin, '/indexer', 'POST', { ...json, origin }, '{}'), 200);
    assert.equal(seenHttp.length, n + 2, 'only the accepted requests reached the upstream');
  });
});

test('PAGE_HOST_PUBLIC_ORIGIN: an https origin alone (http only on loopback)', () => {
  const load = (v: string) => loadConfig({ PASSPORT_DIR: passport, ...UMBRA, PAGE_HOST_PUBLIC_ORIGIN: v }).publicOrigin?.origin;
  assert.equal(load('https://evm-demo.umbradb.com'), 'https://evm-demo.umbradb.com');
  assert.equal(load('https://evm-demo.umbradb.com/'), 'https://evm-demo.umbradb.com');
  assert.equal(load('http://localhost:18480'), 'http://localhost:18480');
  assert.equal(loadConfig({ PASSPORT_DIR: passport, ...UMBRA }).publicOrigin, undefined);
  for (const [bad, message] of [
    ['evm-demo.umbradb.com', /is not a URL/],
    ['http://evm-demo.umbradb.com', /must be an https origin/],
    ['https://evm-demo.umbradb.com/app', /an origin alone/],
    ['https://user:pw@evm-demo.umbradb.com', /an origin alone/],
    ['https://evm-demo.umbradb.com/?x=1', /an origin alone/],
  ] as const) {
    assert.throws(() => load(bad), (e: Error) => e instanceof ConfigError && message.test(e.message), bad);
  }
});

const PAGE_SETTINGS = {
  PAGE_HOST_PROOF_SERVER: 'http://127.0.0.1:21001',
  PAGE_HOST_RELAY: 'http://127.0.0.1:21002/',
  PAGE_HOST_NETWORK: 'preprod',
};

test('page settings: {} when none is set; all three, or only those given, as JSON', async () => {
  const none = await fetch(`${host.origin()}/host/config`);
  assert.equal(none.status, 200);
  assert.deepEqual(await none.json(), {});
  await withHost(PAGE_SETTINGS, async (origin) => {
    const res = await fetch(`${origin}/host/config`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/json');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), {
      proofServer: 'http://127.0.0.1:21001',
      relayUrl: 'http://127.0.0.1:21002',
      networkId: 'preprod',
    });
    assert.equal((await fetch(`${origin}/host/config`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${origin}/host/test-config`)).status, 404, 'the old route is gone');
  });
  await withHost({ PAGE_HOST_RELAY: 'http://127.0.0.1:20001', PAGE_HOST_NETWORK: 'undeployed', PAGE_HOST_PROOF_SERVER: ' ' }, async (origin) => {
    assert.deepEqual(await (await fetch(`${origin}/host/config`)).json(), { relayUrl: 'http://127.0.0.1:20001', networkId: 'undeployed' });
  });
});

test('page settings: a bad value, or a setting under its old name, stops the host at start, naming the setting', () => {
  const bad: [Record<string, string>, RegExp][] = [
    [{ PAGE_HOST_RELAY: '127.0.0.1:21002' }, /^page host: PAGE_HOST_RELAY is not a URL$/m],
    [{ PAGE_HOST_NETWORK: 'Preprod!' }, /^page host: PAGE_HOST_NETWORK must be 1 to 32 lower-case letters/m],
    [{ PAGE_HOST_PROOF_SERVER: 'ftp://127.0.0.1:6300' }, /^page host: PAGE_HOST_PROOF_SERVER must be an http or https URL$/m],
    [{ PAGE_HOST_RELAY: 'http://user:pw@127.0.0.1:1' }, /^page host: PAGE_HOST_RELAY must not carry credentials/m],
    [{ PAGE_HOST_RELAY: 'http://127.0.0.1:1/?token=x' }, /^page host: PAGE_HOST_RELAY must not carry credentials, a query/m],
    [{ PAGE_HOST_TEST_RELAY: 'http://127.0.0.1:21002' }, /^page host: PAGE_HOST_TEST_RELAY is now PAGE_HOST_RELAY$/m],
    [{ PAGE_HOST_TEST_UMBRA: 'http://127.0.0.1:21003' }, /^page host: PAGE_HOST_TEST_UMBRA is no longer used/m],
  ];
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  for (const [env, message] of bad) {
    assert.throws(() => loadConfig({ PASSPORT_DIR: passport, ...UMBRA, ...env }), (e: Error) => e instanceof ConfigError && message.test(`page host: ${e.message}`));
    const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', main], {
      env: { PATH: process.env.PATH, PASSPORT_DIR: passport, PAGE_HOST_PORT: '0', PAGE_HOST_DIST: dist, ...UMBRA, ...env },
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(run.status, 2, `${Object.keys(env)[0]}: exit status`);
    assert.match(run.stderr, message);
    assert.equal(run.stdout, '', 'the host did not start');
  }
});

test('page settings never carry the project id or anything from the env file', async () => {
  const envFile = join(root, 'secrets-with-page-settings.env');
  writeFileSync(envFile, `PAGE_HOST_BLOCKFROST_PROJECT_ID=${KEY}\nPAGE_HOST_RELAY=http://127.0.0.1:20002\nRELAY_TOKEN=tokenFromTheFile\n`);
  await withHost({ PAGE_HOST_SECRETS_ENV_FILE: envFile }, async (origin) => {
    assert.deepEqual(await (await fetch(`${origin}/host/config`)).json(), {}, 'nothing is read from the env file');
  });
  await withHost({ PAGE_HOST_SECRETS_ENV_FILE: envFile, ...PAGE_SETTINGS }, async (origin) => {
    const body = await (await fetch(`${origin}/host/config`)).text();
    assert.deepEqual(Object.keys(JSON.parse(body)).sort(), ['networkId', 'proofServer', 'relayUrl']);
    for (const needle of [KEY, 'tokenFromTheFile', '20002']) assert.ok(!body.includes(needle), 'no value from the env file');
  });
});

const APP_ID = 'ab'.repeat(32);
const REG_ID = 'cd'.repeat(32);
const TEE = () => ({
  PAGE_HOST_TEE_ATTESTATION_URL: `http://127.0.0.1:${upstreamPort}`,
  PAGE_HOST_TEE_WARDEN_URL: `http://127.0.0.1:${upstreamPort}/warden/`,
  PAGE_HOST_TEE_APPLICATION_ID: `0x${APP_ID.toUpperCase()}`,
  PAGE_HOST_TEE_REGISTRATION_ID: REG_ID,
});

test('attested UmbraDB: the relay forwards each AKX and Warden route to its upstream, the body as it is', async () => {
  await withHost(TEE(), async (origin) => {
    const status = await (await fetch(`${origin}/host/status`)).json() as { umbradbUpstream: unknown; umbradbTee: unknown };
    assert.equal(status.umbradbUpstream, null);
    assert.deepEqual(status.umbradbTee, {
      attestationUrl: `http://127.0.0.1:${upstreamPort}`,
      wardenUrl: `http://127.0.0.1:${upstreamPort}/warden`,
      applicationId: APP_ID,
      registrationId: REG_ID,
      registryKey: REG_ID,
    });
    const routes: [string, 'GET' | 'POST', string][] = [
      ['/tee/attestation/attestation.json', 'GET', '/attestation.json'],
      ['/tee/attestation/tee_attestation/enclave-key', 'GET', '/tee_attestation/enclave-key'],
      ['/tee/attestation/tee_attestation/session', 'POST', '/tee_attestation/session'],
      ['/tee/attestation/tee_attestation/session/complete', 'POST', '/tee_attestation/session/complete'],
      ['/tee/attestation/tee_attestation/proxy', 'POST', '/tee_attestation/proxy'],
      ['/tee/warden/dapps/verify_attestation', 'POST', '/warden/dapps/verify_attestation'],
    ];
    for (const [path, method, upstreamPath] of routes) {
      const n = seenHttp.length;
      const body = method === 'POST' ? JSON.stringify({ sid: 'c2lk', ciphertext: path }) : undefined;
      const res = await fetch(`${origin}${path}`, { method, headers: { origin, ...(body ? { 'content-type': 'application/json' } : {}) }, body });
      assert.equal(res.status, 200, path);
      const seen = seenHttp[n]!;
      assert.equal(seen.method, method, path);
      assert.equal(seen.url, upstreamPath, path);
      if (body) assert.deepEqual(await res.json(), { data: { echo: body } });
    }
  });
});

test('attested UmbraDB: other paths, methods, queries, types and origins are refused; none is set by default', async () => {
  assert.equal((await fetch(`${host.origin()}/tee/attestation/attestation.json`)).status, 404, 'no TEE on the shared host');
  await withHost(TEE(), async (origin) => {
    const n = seenHttp.length;
    const post = (path: string, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
      fetch(`${origin}${path}`, { method: 'POST', headers, body: '{}' }).then((r) => r.status);
    assert.equal(await post('/tee/attestation/tee_attestation/run'), 404);
    assert.equal(await post('/tee/attestation/holdings/sessions/open'), 404);
    assert.equal(await post('/tee/warden/dapps/register'), 404);
    assert.equal(await post('/tee/indexer'), 404, 'the page reads no registry');
    assert.equal(await post('/tee/attestation/attestation.json'), 405);
    assert.equal((await fetch(`${origin}/tee/attestation/tee_attestation/session`)).status, 405);
    assert.equal(await post('/tee/warden/dapps/verify_attestation?x=1'), 400);
    assert.equal(await post('/tee/warden/dapps/verify_attestation', { 'content-type': 'text/plain' }), 415);
    assert.equal(await post('/tee/warden/dapps/verify_attestation', { 'content-type': 'application/json', origin: 'https://evil.example' }), 403);
    assert.equal(seenHttp.length, n, 'nothing reached the upstream');
  });
});

test('attested UmbraDB settings: all or none, https or loopback, 64 hex ids (the registration\'s after staging: in the staging registry), not with PAGE_HOST_UMBRADB_URL', () => {
  const base = { PASSPORT_DIR: passport };
  const tee = { ...TEE(), PAGE_HOST_TEE_ATTESTATION_URL: 'https://attestation.example', PAGE_HOST_TEE_WARDEN_URL: 'https://warden.example' };
  assert.equal(loadConfig({ ...base, ...UMBRA }).tee, undefined);
  const c = loadConfig({ ...base, ...tee }).tee;
  assert.equal(c?.applicationId, APP_ID);
  assert.equal(c?.registrationId, REG_ID);
  assert.equal(c?.registryKey, REG_ID, 'a bare id: a production registration');
  const staged = loadConfig({ ...base, ...tee, PAGE_HOST_TEE_REGISTRATION_ID: `staging:0x${REG_ID.toUpperCase()}` }).tee;
  assert.equal(staged?.registrationId, REG_ID, 'the Warden gets the bare id');
  assert.equal(staged?.registryKey, `staging:${REG_ID}`);
  const bad: [Record<string, string>, RegExp][] = [
    [{ PAGE_HOST_TEE_APPLICATION_ID: APP_ID }, /needs all of .*missing PAGE_HOST_TEE_ATTESTATION_URL/],
    [{ ...tee, PAGE_HOST_TEE_REGISTRATION_ID: '' }, /missing PAGE_HOST_TEE_REGISTRATION_ID/],
    [{ ...tee, PAGE_HOST_TEE_WARDEN_URL: 'http://warden.example' }, /PAGE_HOST_TEE_WARDEN_URL must be an https URL/],
    [{ ...tee, PAGE_HOST_TEE_ATTESTATION_URL: 'https://attestation.example/tee_attestation' }, /the attestation host alone/],
    [{ ...tee, PAGE_HOST_TEE_WARDEN_URL: 'https://warden.example/?k=1' }, /must not carry a query/],
    [{ ...tee, PAGE_HOST_TEE_REGISTRATION_ID: 'cd'.repeat(31) }, /PAGE_HOST_TEE_REGISTRATION_ID must be 64 hex digits/],
    [{ ...tee, PAGE_HOST_TEE_REGISTRATION_ID: `preview:${REG_ID}` }, /PAGE_HOST_TEE_REGISTRATION_ID must be 64 hex digits/],
    [{ ...tee, PAGE_HOST_UMBRADB_URL: 'https://umbradb.example' }, /not both/],
  ];
  for (const [env, message] of bad) assert.throws(() => loadConfig({ ...base, ...env }), (e: Error) => e instanceof ConfigError && message.test(e.message), message.source);
});
