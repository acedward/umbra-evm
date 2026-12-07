// The relay's HTTP interface (FR-010 to FR-015):
//   POST /balance  {"tx": hex of a proved, unbound transaction, "ttl"?: ISO time}  → {"tx": hex of the finalized one, …}
//   POST /submit   {"tx": hex of a finalized transaction}                          → {"txId": …}
//   POST /relay    {"tx": hex of a proved, unbound transaction, "ttl"?: ISO time}  → {"txId": …, …}
//   GET  /status   the wallet's addresses, balances and sync state, and the indexer request count; never a key.
// One transaction at a time: every POST runs inside one queue. A request whose Origin is not configured is refused
// (a browser on another site could otherwise post a "simple" request without a preflight); POSTs must be JSON.

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import type { RelayConfig } from './config.ts';
import { indexerCounts } from './indexer-counter.ts';
import { errorText, log } from './log.ts';
import { RelayError, type RelayWallet } from './wallet.ts';

/** Promise-chain mutex: the relay balances one transaction at a time (FR-012). */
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

export function startServer(cfg: RelayConfig, wallet: RelayWallet): Promise<RelayServer> {
  const queue = new SerialQueue();
  const tokenDigest = cfg.token === undefined ? undefined : digest(cfg.token);
  let nextRequest = 1;

  /** The TTL the balancing intent gets: the caller's, when it lies between 15 s and the configured TTL from now;
   *  otherwise the configured TTL (node 2.1.0 refuses longer windows, and one within ~10 s is already expired). */
  const ttlFor = (asked: Date | undefined): Date => {
    const now = Date.now();
    if (asked && asked.getTime() >= now + 15_000 && asked.getTime() <= now + cfg.txTtlMs) return asked;
    return new Date(now + cfg.txTtlMs);
  };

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
        feeMargin: wallet.feeMargin,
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
        const txId = await wallet.submit(bytes);
        log('info', 'submitted', { rid, txId, ms: Date.now() - startedAt });
        return { txId };
      }
      // The previous transaction's block settles first; the TTL counts from after that wait.
      const settleWaitMs = await wallet.settled();
      const ttl = ttlFor(asked);
      const b = await wallet.balance(bytes, ttl);
      const balanceMs = Date.now() - startedAt;
      log('info', 'balanced', {
        rid,
        txHash: b.txHash,
        estimatedFeeSpecks: b.estimatedFeeSpecks,
        ttl: ttl.toISOString(),
        ttlLeftMs: ttl.getTime() - Date.now(),
        ms: balanceMs,
        settleWaitMs,
      });
      if (route === 'POST /balance') {
        return {
          tx: bytesToHex(b.finalized),
          txHash: b.txHash,
          identifiers: b.identifiers,
          estimatedFeeSpecks: b.estimatedFeeSpecks.toString(),
          ttl: ttl.toISOString(),
        };
      }
      const txId = await wallet.submit(b.finalized);
      log('info', 'submitted', { rid, txId, ms: Date.now() - startedAt, ttlLeftMs: ttl.getTime() - Date.now() });
      return {
        txId,
        txHash: b.txHash,
        identifiers: b.identifiers,
        estimatedFeeSpecks: b.estimatedFeeSpecks.toString(),
        ttl: ttl.toISOString(),
        balanceMs,
        totalMs: Date.now() - startedAt,
      };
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
