// For the proving tests with a relay whose RELAY_CORS_ORIGINS does not list the test host's origin (a relay started
// for another page): a forwarder on 127.0.0.1 that sends the page's relay requests on without the browser's Origin,
// as a Node client of the relay sends them, and answers CORS for the page host's origin. The page's relay setting is
// the forwarder; the browser's own requests are not intercepted (a Playwright route would pause every request of the
// browser, a proof request's prover key included).

import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RelayForwarder {
  /** The forwarder's URL, for the page's relay setting. */
  url: string;
  close(): Promise<void>;
}

/** The request headers passed on to the relay: the bearer token and the body's type. */
const PASSED = ['authorization', 'content-type'];
/** The answer headers passed back to the page. */
const RETURNED = ['content-type', 'retry-after'];

export async function startRelayForwarder(relayUrl: string, pageOrigin: string): Promise<RelayForwarder> {
  const target = new URL(relayUrl);
  if (target.protocol !== 'http:') throw new Error(`relay forwarder: ${relayUrl} is not an http URL`);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('Access-Control-Allow-Origin', pageOrigin);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
      res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
      res.writeHead(204).end();
      return;
    }
    const headers: Record<string, string> = {};
    for (const h of PASSED) if (req.headers[h] !== undefined) headers[h] = String(req.headers[h]);
    const upstream = request(
      { protocol: target.protocol, hostname: target.hostname, port: target.port, method: req.method, path: `${target.pathname.replace(/\/$/, '')}${req.url ?? '/'}`, headers },
      (answer) => {
        const back: Record<string, string> = {};
        for (const h of RETURNED) if (answer.headers[h] !== undefined) back[h] = String(answer.headers[h]);
        res.writeHead(answer.statusCode ?? 502, back);
        answer.pipe(res);
      },
    );
    upstream.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `relay forwarder: ${e.message}` }));
    });
    req.pipe(upstream);
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((ok) => {
        server.close(() => ok());
        server.closeAllConnections();
      }),
  };
}
