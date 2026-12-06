// The HTTP service: API keys, registrations, the mock-only amounts route, and the JSON-RPC at `/?api-key=<key>`.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleRpc, rpcErrorResponse, type RpcResponse } from './rpc.ts';
import { Store, UnknownApiKeyError, type PostedAmount } from './store.ts';
import {
  InputError,
  kindParts,
  parseAmount,
  parseApiKeyField,
  parseDecimals,
  parseEvmAddress,
  parseHex32,
  parseKind,
  parseName,
  parseSymbol,
  parseViewingKey,
} from './values.ts';

export interface MockOptions {
  host: string;
  port: number;
  /** `Access-Control-Allow-Origin` for the page, which runs on another port. */
  corsOrigin: string;
  /** One line per request; never given a key, a viewing key or a body. */
  log: (line: string) => void;
  now: () => number;
}

export interface RunningMock {
  url: string;
  port: number;
  store: Store;
  close: () => Promise<void>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const MAX_BODY_BYTES = 1 << 20;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function assertLoopbackHost(host: string): void {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`refusing to listen on ${host}: the mock listens on loopback only (127.0.0.1, ::1, localhost)`);
  }
}

export async function startMock(options: MockOptions): Promise<RunningMock> {
  assertLoopbackHost(options.host);
  const store = new Store();
  const server = createServer((req, res) => {
    void route(store, options, req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const host = options.host.includes(':') ? `[${options.host}]` : options.host;
  return { url: `http://${host}:${port}`, port, store, close: () => closeServer(server) };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

async function route(store: Store, options: MockOptions, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://mock');
  let note = '';
  res.setHeader('Access-Control-Allow-Origin', options.corsOrigin);
  try {
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
      res.writeHead(204).end();
      return;
    }
    if (req.method !== 'POST') {
      throw new HttpError(405, 'only POST is served');
    }
    if (url.pathname === '/') {
      note = await serveRpc(store, options, url, req, res);
      return;
    }
    const body = await readJson(req);
    switch (url.pathname) {
      case '/api-keys':
        sendJson(res, 201, { apiKey: store.issueApiKey() });
        return;
      case '/registrations': {
        const registration = parseRegistration(body);
        const created = store.register(registration);
        const { kind, contractAddress, evmAddress } = registration;
        const { version } = kindParts(kind);
        sendJson(res, created ? 201 : 200, { created, registration: { kind, version, contractAddress, evmAddress } });
        return;
      }
      case '/mock/amounts': {
        const { kind, contractAddress, viewingKey, posted } = parseAmounts(body);
        const tokens = store.setAmounts(kind, contractAddress, viewingKey, posted);
        res.setHeader('X-Mock-Only', 'true');
        sendJson(res, 200, { mockOnly: true, tokens });
        return;
      }
      default:
        throw new HttpError(404, 'no such route');
    }
  } catch (error) {
    const status =
      error instanceof HttpError ? error.status
      : error instanceof UnknownApiKeyError ? 403
      : error instanceof InputError ? 400
      : 500;
    const message = status === 500 ? 'internal error' : (error as Error).message;
    if (status === 500) {
      options.log(`internal error: ${(error as Error).stack ?? String(error)}`);
    }
    if (!res.headersSent) {
      sendJson(res, status, { error: message });
    }
  } finally {
    options.log(`${new Date(options.now()).toISOString()} ${req.method} ${url.pathname} ${res.statusCode}${note}`);
  }
}

/** Returns the methods called, for the log line. */
async function serveRpc(
  store: Store,
  options: MockOptions,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<string> {
  const apiKey = url.searchParams.get('api-key');
  if (apiKey === null || !store.hasApiKey(apiKey)) {
    sendJson(res, 401, rpcErrorResponse(null, -32001, 'unknown or missing api-key'));
    return '';
  }
  let body: unknown;
  try {
    body = await readJson(req);
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }
    sendJson(res, 200, rpcErrorResponse(null, -32700, 'parse error'));
    return ' parse-error';
  }
  const methods: string[] = [];
  const response: RpcResponse | RpcResponse[] | undefined = handleRpc(body, {
    store,
    apiKey,
    now: options.now,
    onMethod: (method) => methods.push(method),
  });
  if (response === undefined) {
    res.writeHead(204).end();
  } else {
    sendJson(res, 200, response);
  }
  return methods.length > 0 ? ` ${methods.join(',')}` : '';
}

/** The decision-4 tuple: `[kind, contract address, viewing key, api key, evm address]`. */
function parseRegistration(body: unknown) {
  if (!Array.isArray(body) || body.length !== 5) {
    throw new InputError('a registration is a JSON array of five strings: kind, contract address, viewing key, api key, evm address');
  }
  const [kind, contractAddress, viewingKey, apiKey, evmAddress] = body as unknown[];
  return {
    kind: parseKind(kind),
    contractAddress: parseHex32(contractAddress, 'contract address'),
    viewingKey: parseViewingKey(viewingKey),
    apiKey: parseApiKeyField(apiKey),
    evmAddress: parseEvmAddress(evmAddress),
  };
}

function parseAmounts(body: unknown) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new InputError('amounts are a JSON object: kind, contractAddress, viewingKey, tokens');
  }
  const { kind, contractAddress, viewingKey, tokens } = body as Record<string, unknown>;
  if (!Array.isArray(tokens) || tokens.length === 0 || tokens.length > 256) {
    throw new InputError('tokens must be an array of 1 to 256 entries');
  }
  const posted: PostedAmount[] = tokens.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new InputError('each token entry is an object');
    }
    const { tokenType, amount, name, symbol, decimals } = entry as Record<string, unknown>;
    return {
      tokenType: tokenType === undefined || tokenType === null ? null : parseHex32(tokenType, 'token type'),
      amount: parseAmount(amount),
      name: parseName(name),
      symbol: parseSymbol(symbol),
      decimals: parseDecimals(decimals),
    };
  });
  return {
    kind: parseKind(kind),
    contractAddress: parseHex32(contractAddress, 'contract address'),
    viewingKey: parseViewingKey(viewingKey),
    posted,
  };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, 'body larger than 1 MiB');
    }
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new InputError('body is not JSON');
  }
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const text = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}
