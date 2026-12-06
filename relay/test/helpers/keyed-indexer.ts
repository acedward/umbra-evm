// The indexer as a client driver reaches it when the indexer needs a key in its URL (Blockfrost's `?project_id=<id>`,
// the form midnight-js uses). The key comes from the environment (INDEXER_PROJECT_ID), never from the command line;
// once installed, every line the driver writes has the key cut out. The driver's indexer requests are counted:
// HTTP requests and WebSocket upgrades at the `http`/`https` modules (midnight-js's cross-fetch and `ws` both go
// through them), and received WebSocket messages through the WebSocket class handed to the indexer provider.

import http from 'node:http';
import https from 'node:https';
import { WebSocket } from 'ws';

export interface IndexerCounts {
  httpRequests: number;
  wsConnections: number;
  wsMessagesReceived: number;
}

export interface KeyedIndexer {
  httpUrl: string;
  wsUrl: string;
  /** A `ws` WebSocket that counts the messages it receives from the indexer. */
  WebSocket: typeof WebSocket;
  counts: IndexerCounts;
}

function withKey(url: string, key: string | undefined): string {
  const u = new URL(url);
  if (u.searchParams.has('project_id')) throw new Error('an indexer URL must not carry a project_id: give the key as INDEXER_PROJECT_ID');
  if (key === undefined) return url;
  u.searchParams.set('project_id', key);
  return u.toString();
}

function redactStream(stream: NodeJS.WriteStream, secrets: string[]): void {
  const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    let text = typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
    for (const s of secrets) text = text.split(s).join('[redacted]');
    return write(text, ...rest);
  }) as NodeJS.WriteStream['write'];
}

function hostOf(arg: unknown): { host: string; upgrade: boolean } {
  if (typeof arg === 'string' || arg instanceof URL) {
    try {
      return { host: new URL(String(arg)).hostname, upgrade: false };
    } catch {
      return { host: '', upgrade: false };
    }
  }
  const o = (arg ?? {}) as { hostname?: string; host?: string; headers?: Record<string, unknown> };
  const host = (o.hostname ?? o.host ?? '').replace(/:\d+$/, '');
  const upgrade = Object.entries(o.headers ?? {}).some(([k, v]) => k.toLowerCase() === 'upgrade' && String(v).toLowerCase() === 'websocket');
  return { host, upgrade };
}

/** Adds the key to both URLs, redacts it from stdout and stderr, and starts counting the requests to the indexer. */
export function keyedIndexer(httpUrl: string, wsUrl: string): KeyedIndexer {
  const key = process.env.INDEXER_PROJECT_ID?.trim() || undefined;
  const keyedHttp = withKey(httpUrl, key);
  const keyedWs = withKey(wsUrl, key);
  if (key !== undefined) {
    redactStream(process.stdout, [keyedHttp, keyedWs, key]);
    redactStream(process.stderr, [keyedHttp, keyedWs, key]);
  }
  const counts: IndexerCounts = { httpRequests: 0, wsConnections: 0, wsMessagesReceived: 0 };
  const hosts = new Set([new URL(httpUrl).hostname, new URL(wsUrl).hostname]);
  for (const mod of [http, https]) {
    const request = mod.request.bind(mod) as (...a: unknown[]) => http.ClientRequest;
    (mod as { request: unknown }).request = (...a: unknown[]) => {
      const { host, upgrade } = hostOf(a[0]);
      if (hosts.has(host)) {
        if (upgrade) counts.wsConnections++;
        else counts.httpRequests++;
      }
      return request(...a);
    };
  }
  class CountingWebSocket extends WebSocket {
    constructor(address: string | URL | null, ...rest: unknown[]) {
      super(address as string | URL, ...(rest as []));
      this.on('message', () => {
        counts.wsMessagesReceived++;
      });
    }
  }
  return { httpUrl: keyedHttp, wsUrl: keyedWs, WebSocket: CountingWebSocket, counts };
}
