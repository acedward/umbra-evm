// The page host against stand-in upstreams: static files, circuit files, the indexer forward (HTTP and WebSocket)
// with the key added upstream only, and the refusals.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  const c = loadConfig({ PASSPORT_DIR: passport, PAGE_HOST_SECRETS_ENV_FILE: envFile });
  assert.equal(c.projectId, KEY);
  assert.equal(c.indexerHttp.href, 'https://midnight-preprod.blockfrost.io/api/v0');
  assert.equal(c.indexerWs.href, 'wss://midnight-preprod.blockfrost.io/api/v0/ws');
  assert.equal(c.address, '127.0.0.1');
  try {
    loadConfig({ PASSPORT_DIR: passport, PAGE_HOST_BLOCKFROST_PROJECT_ID: 'bad key!' });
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

test('serves the CftToken build\'s circuit files under /zk/cft/, and none without CFT_DIR', async () => {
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

  const without = loadConfig({ PASSPORT_DIR: passport, PAGE_HOST_PORT: '0', PAGE_HOST_DIST: dist });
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
