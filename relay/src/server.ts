// The relay's HTTP interface:
//   POST /balance  {"tx": hex of a proved, unbound transaction, "ttl"?: ISO time}  → {"tx": hex of the finalized one, …}
//   POST /submit   {"tx": hex of a finalized transaction}                          → {"txId": …, "txHash": …, …}
//   POST /relay    {"tx": hex of a proved, unbound transaction, "ttl"?: ISO time}  → {"txId": …, …}
//   GET  /status   the wallet's addresses, balances and sync state, and the indexer request count; never a key.
// A submission the node refuses for its fee is balanced again and resubmitted inside the same request (wallet.ts); the
// answer names the transaction the node accepted.
// One transaction at a time: every POST runs inside one queue. A request whose Origin is not configured is refused
// (a browser on another site could otherwise post a "simple" request without a preflight); POSTs must be JSON.

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import type { RelayConfig } from './config.ts';
import { policyStatus } from './fee-policy.ts';
import { indexerCounts } from './indexer-counter.ts';
import { errorText, log } from './log.ts';
import { RelayError, type BalanceResult, type RelayWallet, type SubmitResult } from './wallet.ts';

/** Promise-chain mutex: the relay balances one transaction at a time. */
class SerialQueue {
  #tail: Promise<unknown> = Promise.resolve();
  #waiting = 0;
  get length(): number {
    return this.#waiting;
  }
  run<T>(job: () => Promise<T>): Promise<T> {
    this.#waiting++;
    const result = this.#tail.then(job, job);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result.finally(() => {
      this.#waiting--;
    });
  }
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

function digest(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest();
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new RelayError(413, `the body is larger than ${limit} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

interface TxRequest {
  bytes: Uint8Array;
  ttl: Date | undefined;
}

function parseTxRequest(text: string): TxRequest {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new RelayError(400, 'the body is not JSON');
  }
  if (!body || typeof body !== 'object') throw new RelayError(400, 'the body must be a JSON object');
  const { tx, ttl } = body as { tx?: unknown; ttl?: unknown };
  if (typeof tx !== 'string' || tx.length === 0 || tx.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(tx)) {
    throw new RelayError(400, '"tx" must be the transaction\'s bytes in hex');
  }
  let ttlDate: Date | undefined;
  if (ttl !== undefined && ttl !== null) {
    ttlDate = new Date(typeof ttl === 'number' ? ttl : String(ttl));
    if (Number.isNaN(ttlDate.getTime())) throw new RelayError(400, '"ttl" must be an ISO time or epoch milliseconds');
  }
  return { bytes: hexToBytes(tx), ttl: ttlDate };
}

export interface RelayServer {
  server: Server;
  close(): Promise<void>;
}

/** What an answer says of a balance: the fee estimate, the fee declared and the multiplier. */
function feeFields(b: Omit<BalanceResult, 'finalized'>) {
  return {
    estimatedFeeSpecks: b.estimatedFeeSpecks.toString(),
    declaredFeeSpecks: b.declaredFeeSpecks.toString(),
    feeMultiplier: b.multiplierMilli / 1000,
  };
}

/** The answer to a submission: the accepted transaction, how it was balanced (when this relay balanced it) and the
 *  submissions refused for their fee before it. */
function submitAnswer(r: SubmitResult) {
  return {
    txId: r.txId,
    txHash: r.txHash,
    ...(r.balance ? { identifiers: r.balance.identifiers, ttl: r.balance.ttl.toISOString(), ...feeFields(r.balance) } : {}),
    declaredFeeSpecks: r.declaredFeeSpecks.toString(),
    feeRetries: r.feeAttempts.length,
    ...(r.feeAttempts.length > 0 ? { feeAttempts: r.feeAttempts } : {}),
  };
}

export function startServer(cfg: RelayConfig, wallet: RelayWallet): Promise<RelayServer> {
  const queue = new SerialQueue();
  const tokenDigest = cfg.token === undefined ? undefined : digest(cfg.token);
  let nextRequest = 1;

  const handle = async (req: IncomingMessage, res: ServerResponse, rid: string): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://relay.invalid');
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!cfg.corsOrigins.includes(origin)) throw new RelayError(403, 'this origin is not allowed');
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'authorization, content-type',
        'Access-Control-Max-Age': '600',
      });
      res.end();
      return;
    }
    if (tokenDigest) {
      const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
      if (!m || !timingSafeEqual(digest(m[1]!), tokenDigest)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        throw new RelayError(401, 'a valid bearer token is required');
      }
    }

    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /status') {
      return send(res, 200, {
        ...wallet.status(),
        relay: { ...wallet.stats, queue: queue.length, proofServer: 'own (configured)', tokenRequired: !!tokenDigest },
        feePolicy: policyStatus(wallet.feePolicy),
        indexerRequests: { ...indexerCounts },
      });
    }
    if (route !== 'POST /balance' && route !== 'POST /submit' && route !== 'POST /relay') {
      const known = ['/status', '/balance', '/submit', '/relay'].includes(url.pathname);
      throw new RelayError(known ? 405 : 404, known ? 'method not allowed' : 'not found');
    }
    if (!/^application\/json(;|$)/i.test(req.headers['content-type'] ?? '')) {
      throw new RelayError(415, 'the body must be application/json');
    }
    const { bytes, ttl: asked } = parseTxRequest(await readBody(req, cfg.maxBodyBytes));

    const queuedAt = Date.now();
    const result = await queue.run(async () => {
      const startedAt = Date.now();
      log('info', 'start', { rid, route: url.pathname, bytes: bytes.length, queuedMs: startedAt - queuedAt });
      if (route === 'POST /submit') {
        const r = await wallet.submit(bytes, rid);
        log('info', 'submitted', { rid, txId: r.txId, txHash: r.txHash, feeMultiplier: r.balance ? r.balance.multiplierMilli / 1000 : null, declaredFeeSpecks: r.declaredFeeSpecks, feeRetries: r.feeAttempts.length, ms: Date.now() - startedAt });
        return submitAnswer(r);
      }
      // The previous transaction's block settles first; the TTL counts from after that wait.
      const settleWaitMs = await wallet.settled();
      const b = await wallet.balance(bytes, asked);
      const balanceMs = Date.now() - startedAt;
      log('info', 'balanced', {
        rid,
        txHash: b.txHash,
        ...feeFields(b),
        ttl: b.ttl.toISOString(),
        ttlLeftMs: b.ttl.getTime() - Date.now(),
        ms: balanceMs,
        settleWaitMs,
      });
      if (route === 'POST /balance') {
        return {
          tx: bytesToHex(b.finalized),
          txHash: b.txHash,
          identifiers: b.identifiers,
          ...feeFields(b),
          ttl: b.ttl.toISOString(),
        };
      }
      const r = await wallet.submit(b.finalized, rid);
      const ttl = r.balance?.ttl ?? b.ttl;
      log('info', 'submitted', { rid, txId: r.txId, txHash: r.txHash, feeMultiplier: r.balance ? r.balance.multiplierMilli / 1000 : null, declaredFeeSpecks: r.declaredFeeSpecks, feeRetries: r.feeAttempts.length, ms: Date.now() - startedAt, ttlLeftMs: ttl.getTime() - Date.now() });
      return { ...submitAnswer(r), balanceMs, totalMs: Date.now() - startedAt };
    });
    send(res, 200, result);
  };

  const server = createServer((req, res) => {
    const rid = `r${nextRequest++}`;
    handle(req, res, rid).catch((e: unknown) => {
      const status = e instanceof RelayError ? e.status : 500;
      if (status >= 500) wallet.stats.failed++;
      else if (status === 400 || status === 422) wallet.stats.refused++;
      const message = e instanceof RelayError ? e.message : 'internal error';
      log(status >= 500 ? 'error' : 'warn', 'refused', {
        rid,
        method: req.method,
        path: (req.url ?? '').split('?')[0],
        status,
        error: e instanceof RelayError ? e.message : errorText(e),
      });
      if (e instanceof RelayError && e.retryAfterSeconds !== undefined) {
        res.setHeader('Retry-After', String(e.retryAfterSeconds));
      }
      send(res, status, { ...(e instanceof RelayError ? e.fields : undefined), error: message });
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host, () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string' || !['127.0.0.1', '::1'].includes(addr.address)) {
        server.close();
        reject(new Error('the relay is not bound to a loopback address'));
        return;
      }
      log('info', 'listening', { host: addr.address, port: addr.port });
      resolve({
        server,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(body, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}
