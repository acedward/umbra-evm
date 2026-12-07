// The page's replay of a contract's actions against a stand-in indexer: a subscription that sends nothing is opened
// again, the replay gives up after its attempts, and a replay from a later height asks the indexer for the first
// block on (the stand-in, like Blockfrost's Preprod indexer, sends nothing for a later height offset).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { after, before, test } from 'node:test';

import { contractActions } from '../../src/chain.ts';

const ADDRESS = 'ab'.repeat(32);
const DEPLOY = { __typename: 'ContractDeploy', transaction: { hash: '01'.repeat(32), block: { height: 10 }, identifiers: [] } };
const CALL = { __typename: 'ContractCall', entryPoint: 'activate', transaction: { hash: '02'.repeat(32), block: { height: 12 }, identifiers: [] } };

let server: Server;
let connections = 0;
/** The height offset of each subscription, in order. */
let heights: unknown[] = [];
/** Whether subscription number `n` (from 1), at height offset `height`, replays the actions or stays silent. */
let replays: (n: number, height: unknown) => boolean = () => true;

/** Text frames a client sent (masked, lengths up to 65535), as far as `buf` holds whole frames. */
function clientTexts(buf: Buffer): string[] {
  const out: string[] = [];
  let at = 0;
  while (at + 2 <= buf.length) {
    let len = buf[at + 1]! & 0x7f;
    let head = 2;
    if (len === 126) {
      len = buf.readUInt16BE(at + 2);
      head = 4;
    }
    const mask = buf.subarray(at + head, at + head + 4);
    const payload = buf.subarray(at + head + 4, at + head + 4 + len);
    if ((buf[at]! & 0x0f) === 1) out.push(Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!)).toString());
    at += head + 4 + len;
  }
  return out;
}

/** One unmasked server text frame. */
function serverText(text: string): Buffer {
  const body = Buffer.from(text);
  const head = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([head, body]);
}

before(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { contractAction: CALL } }));
    });
  });
  server.on('upgrade', (req: IncomingMessage, socket: Socket) => {
    const n = ++connections;
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: graphql-transport-ws\r\n\r\n`);
    socket.on('error', () => undefined);
    socket.on('data', (buf: Buffer) => {
      if ((buf[0]! & 0x0f) === 8) return socket.end();
      for (const text of clientTexts(buf)) {
        const msg = JSON.parse(text) as { type: string; id?: string; payload?: { variables?: { height?: unknown } } };
        if (msg.type === 'connection_init') socket.write(serverText(JSON.stringify({ type: 'connection_ack' })));
        if (msg.type === 'subscribe') heights.push(msg.payload?.variables?.height);
        if (msg.type === 'subscribe' && replays(n, msg.payload?.variables?.height)) {
          for (const a of [DEPLOY, CALL]) socket.write(serverText(JSON.stringify({ id: msg.id, type: 'next', payload: { data: { contractActions: a } } })));
        }
      }
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  (globalThis as { location?: unknown }).location = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
});
after(() => {
  server.closeAllConnections();
  server.close();
});

test('a silent subscription is opened again, and the replay ends at the latest action', async () => {
  connections = 0;
  replays = (n) => n >= 2;
  const actions = await contractActions(ADDRESS, 0, 300, 3);
  assert.deepEqual(actions.map((a) => [a.kind, a.height]), [['ContractDeploy', 10], ['ContractCall', 12]]);
  assert.equal(connections, 2);
});

test('the replay gives up after its attempts when every subscription stays silent', async () => {
  connections = 0;
  replays = () => false;
  await assert.rejects(contractActions(ADDRESS, 0, 300, 3), /stopped sending, 3 times \(0 actions before the last stop\)/);
  assert.equal(connections, 3);
});

test('a replay from a later height asks for the first block on and keeps the actions from that height', async () => {
  replays = (_n, height) => height === 0;
  for (const [fromHeight, want] of [[11, [['ContractCall', 12]]], [12, [['ContractCall', 12]]], [10, [['ContractDeploy', 10], ['ContractCall', 12]]]] as const) {
    connections = 0;
    heights = [];
    const actions = await contractActions(ADDRESS, fromHeight, 300, 3);
    assert.deepEqual(actions.map((a) => [a.kind, a.height]), want, `from height ${fromHeight}`);
    assert.deepEqual(heights, [0], 'one subscription, at height offset 0');
  }
});
