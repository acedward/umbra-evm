// A forwarding proxy in front of a proof server that records each answer's status (and its text when it is not 200).
// midnight-js drops a refused proof's body, which is the only place the proof server says why it refused.

import { createServer, type Server } from 'node:http';

export interface CapturedExchange {
  route: string;
  requestBytes: number;
  status: number;
  statusText: string;
  /** The answer's text when the status is not 200. */
  text?: string;
  ms: number;
}

export async function proofCapture(target: string): Promise<{ url: string; exchanges: CapturedExchange[]; close(): Promise<void> }> {
  const exchanges: CapturedExchange[] = [];
  const server: Server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(parts);
      const t0 = Date.now();
      try {
        const r = await fetch(`${target}${req.url}`, {
          method: req.method,
          headers: { 'content-type': String(req.headers['content-type'] ?? 'application/octet-stream') },
          ...(req.method === 'POST' ? { body } : {}),
        });
        const out = Buffer.from(await r.arrayBuffer());
        exchanges.push({
          route: String(req.url),
          requestBytes: body.length,
          status: r.status,
          statusText: r.statusText,
          ...(r.status === 200 ? {} : { text: out.toString('utf8').slice(0, 2000) }),
          ms: Date.now() - t0,
        });
        res.writeHead(r.status, r.statusText, { 'content-type': r.headers.get('content-type') ?? 'application/octet-stream' }).end(out);
      } catch (e) {
        res.writeHead(502).end(String(e));
      }
    });
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    exchanges,
    close: () => new Promise((res) => server.close(() => res())),
  };
}
