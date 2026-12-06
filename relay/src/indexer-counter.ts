// Counts the relay's requests to the indexer (questions file Q1: Blockfrost's indexer is paid per request). The wallet
// SDK reads the indexer with the global `fetch` (GraphQL queries) and the global `WebSocket` (graphql-ws
// subscriptions), so both are wrapped here, before the SDK is loaded. Only URLs under the indexer's two base URLs
// (scheme, host and path; the query, which carries the project id, is ignored) are counted; the node's WebSocket is not.

import { WebSocket as WsWebSocket } from 'ws';

export interface IndexerCounts {
  httpRequests: number;
  wsConnections: number;
  wsMessagesSent: number;
  wsMessagesReceived: number;
}

export const indexerCounts: IndexerCounts = {
  httpRequests: 0,
  wsConnections: 0,
  wsMessagesSent: 0,
  wsMessagesReceived: 0,
};

function urlOf(input: unknown): string {
  const raw =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input && typeof input === 'object' && 'url' in input
          ? String((input as { url: unknown }).url)
          : '';
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return '';
  }
}

/** Installs the counting `fetch` and `WebSocket`. The WebSocket is `ws`'s, as Passport's localnet wallet uses. */
export function installIndexerCounter(indexerHttpUrl: string, indexerWsUrl: string): void {
  const httpBase = urlOf(indexerHttpUrl);
  const wsBase = urlOf(indexerWsUrl);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (urlOf(input).startsWith(httpBase)) indexerCounts.httpRequests++;
    return originalFetch(input, init);
  }) as typeof fetch;

  class CountingWebSocket extends WsWebSocket {
    constructor(address: string | URL, ...rest: unknown[]) {
      super(address, ...(rest as []));
      if (urlOf(address).startsWith(wsBase)) {
        indexerCounts.wsConnections++;
        this.on('message', () => {
          indexerCounts.wsMessagesReceived++;
        });
        const send = this.send.bind(this) as (...a: unknown[]) => void;
        this.send = ((...a: unknown[]) => {
          indexerCounts.wsMessagesSent++;
          send(...a);
        }) as WsWebSocket['send'];
      }
    }
  }
  (globalThis as { WebSocket?: unknown }).WebSocket = CountingWebSocket;
}
