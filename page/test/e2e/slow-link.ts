// A slow link in front of the page's host, for the tests of large downloads: a forwarder on 127.0.0.1 that sends the
// host's `/zk/` answers at RATE bytes a second and everything else as it comes. The browser opens the page through it,
// so its requests are not intercepted (a Playwright route would pause every request of the browser).

import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Transform, type TransformCallback } from 'node:stream';

/** 20 MB/s: a 94 MiB prover key takes about 5 s. */
export const RATE = 20_000_000;

/** Sends what passes through at `rate` bytes a second. */
class Throttle extends Transform {
  private sent = 0;
  private readonly start = Date.now();
  constructor(private readonly rate: number) {
    super();
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.sent += chunk.length;
    this.push(chunk);
    const wait = this.start + (this.sent / this.rate) * 1000 - Date.now();
    if (wait > 0) setTimeout(done, wait);
    else done();
  }
}

/** A forwarder to `target` on 127.0.0.1 that sends `/zk/` answers at RATE and everything else as it comes. */
export async function startSlowLink(target: string): Promise<{ url: string; close(): Promise<void> }> {
  const t = new URL(target);
  const server: Server = createServer((req, res) => {
    const up = request({ hostname: t.hostname, port: t.port, method: req.method, path: req.url, headers: { ...req.headers, host: t.host } }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      if (req.url?.startsWith('/zk/')) answer.pipe(new Throttle(RATE)).pipe(res);
      else answer.pipe(res);
    });
    up.on('error', () => res.destroy());
    req.pipe(up);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((ok) => {
      server.close(() => ok());
      server.closeAllConnections();
    }),
  };
}
