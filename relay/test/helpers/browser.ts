// A headless Chromium driven over the DevTools protocol, and a "proof bridge" that sends midnight-js's proof-server
// requests through a page in it: the page, served at http://localhost:<port>, posts each request to the proof server
// with fetch, cross-origin, exactly as the dApp page will (plan P1.5 step 2). midnight-js in Node points its proof
// provider at the bridge; the bridge hands each payload to the page and returns the page's answer.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import * as path from 'node:path';
import { WebSocket } from 'ws';

/** TEST_CHROMIUM (a headless shell or a full Chromium), else the newest headless shell in Playwright's cache. */
export function findChromium(): string | undefined {
  if (process.env.TEST_CHROMIUM) return process.env.TEST_CHROMIUM;
  const cache = path.join(homedir(), '.cache', 'ms-playwright');
  if (!existsSync(cache)) return undefined;
  const dirs = readdirSync(cache).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse();
  for (const d of dirs) {
    const exe = path.join(cache, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
    if (existsSync(exe)) return exe;
  }
  return undefined;
}

export interface Browser {
  version: string;
  /** Opens `url` in a new page and returns a function that evaluates an async expression in it. */
  open(url: string): Promise<{ evaluate<T>(expression: string): Promise<T>; events: Record<string, any>[] }>;
  close(): Promise<void>;
}

export async function launchBrowser(exe: string): Promise<Browser> {
  const profile = mkdtempSync(path.join(tmpdir(), 'aa00083-chromium-'));
  // TEST_CHROMIUM_NO_SANDBOX=1 in a container, where Chromium's sandbox has no user namespaces.
  const flags = [
    '--headless',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    ...(process.env.TEST_CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
  ];
  const child: ChildProcess = spawn(exe, [...flags, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise<string>((resolve, reject) => {
    let err = '';
    const timer = setTimeout(() => reject(new Error(`Chromium did not start: ${err.slice(-500)}`)), 20_000);
    child.stderr!.on('data', (b: Buffer) => {
      err += b.toString('utf8');
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]!);
      }
    });
    child.on('exit', (code) => reject(new Error(`Chromium exited (${code}): ${err.slice(-500)}`)));
  });
  const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
  await new Promise<void>((res, rej) => {
    ws.once('open', () => res());
    ws.once('error', rej);
  });
  let nextId = 1;
  const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const listeners: ((m: any) => void)[] = [];
  ws.on('message', (data) => {
    const m = JSON.parse(String(data));
    if (m.id !== undefined && waiting.has(m.id)) {
      const w = waiting.get(m.id)!;
      waiting.delete(m.id);
      if (m.error) w.reject(new Error(`CDP ${JSON.stringify(m.error)}`));
      else w.resolve(m.result);
    } else for (const l of listeners) l(m);
  });
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> => {
    const id = nextId++;
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
  };
  const version = (await send('Browser.getVersion')).product as string;
  return {
    version,
    async open(url: string) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const events: Record<string, any>[] = [];
      listeners.push((m) => {
        if (m.sessionId !== sessionId) return;
        if (m.method === 'Network.responseReceived' || m.method === 'Network.loadingFailed') events.push({ method: m.method, ...m.params });
      });
      await send('Network.enable', {}, sessionId);
      await send('Page.enable', {}, sessionId);
      await send('Page.navigate', { url }, sessionId);
      for (let i = 0; i < 100; i++) {
        const r = await send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, sessionId);
        if (r.result.value === 'complete') break;
        await new Promise((res) => setTimeout(res, 100));
      }
      return {
        events,
        async evaluate<T>(expression: string): Promise<T> {
          const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
          if (r.exceptionDetails) throw new Error(`page: ${JSON.stringify(r.exceptionDetails)}`);
          return r.result.value as T;
        },
      };
    },
    async close() {
      try {
        await send('Browser.close');
      } catch {
        // already gone
      }
      ws.close();
      if (child.exitCode === null) {
        await new Promise((res) => {
          const t = setTimeout(() => {
            child.kill('SIGKILL');
            res(undefined);
          }, 5_000);
          child.once('exit', () => {
            clearTimeout(t);
            res(undefined);
          });
        });
      }
      rmSync(profile, { recursive: true, force: true });
    },
  };
}

export interface BridgeExchange {
  route: string;
  requestBytes: number;
  status?: number;
  allowOrigin?: string | null;
  responseBytes?: number;
  error?: string;
  ms: number;
}

export interface ProofBridge {
  /** The URL midnight-js's proof provider is given. */
  url: string;
  /** The page's origin, as the proof server sees it. */
  origin: string;
  exchanges: BridgeExchange[];
  /** The Network events Chromium reported for the page (status lines, including preflights). */
  events: Record<string, any>[];
  close(): Promise<void>;
}

function body(req: IncomingMessage): Promise<Buffer> {
  return new Promise((res, rej) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => res(Buffer.concat(parts)));
    req.on('error', rej);
  });
}

/** Starts a bridge whose page (in `browser`) posts every /check and /prove request to `proofServer`. */
export async function proofBridge(browser: Browser, proofServer: string): Promise<ProofBridge> {
  const payloads = new Map<string, Buffer>();
  const results = new Map<string, Buffer>();
  const exchanges: BridgeExchange[] = [];
  let page: Awaited<ReturnType<Browser['open']>> | undefined;
  let n = 0;
  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>proof bridge</title>');
      } else if (req.method === 'GET' && url.pathname.startsWith('/payload/')) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(payloads.get(url.pathname.slice(9)));
      } else if (req.method === 'POST' && url.pathname.startsWith('/result/')) {
        results.set(url.pathname.slice(8), await body(req));
        res.writeHead(204).end();
      } else if (req.method === 'POST' && (url.pathname === '/check' || url.pathname === '/prove')) {
        const id = String(++n);
        payloads.set(id, await body(req));
        const t0 = Date.now();
        const answer = await page!.evaluate<{ status?: number; allowOrigin?: string | null; bytes?: number; error?: string }>(`(async () => {
          try {
            const body = await (await fetch('/payload/${id}')).arrayBuffer();
            const r = await fetch(${JSON.stringify(proofServer + url.pathname)}, {
              method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body,
            });
            const b = new Uint8Array(await r.arrayBuffer());
            await fetch('/result/${id}', { method: 'POST', body: b });
            return { status: r.status, allowOrigin: r.headers.get('access-control-allow-origin'), bytes: b.length };
          } catch (e) {
            return { error: String(e) };
          }
        })()`);
        exchanges.push({ route: url.pathname, requestBytes: payloads.get(id)!.length, ...answer, ms: Date.now() - t0 });
        payloads.delete(id);
        if (answer.error || answer.status === undefined) {
          res.writeHead(502, { 'content-type': 'text/plain' }).end(`the page's request failed: ${answer.error}`);
        } else {
          res.writeHead(answer.status, { 'content-type': 'application/octet-stream' }).end(results.get(id));
        }
        results.delete(id);
      } else {
        res.writeHead(404).end();
      }
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const port = (server.address() as { port: number }).port;
  const origin = `http://localhost:${port}`;
  page = await browser.open(`${origin}/`);
  return {
    url: `http://127.0.0.1:${port}`,
    origin,
    exchanges,
    events: page.events,
    close: () => new Promise((res) => server.close(() => res())),
  };
}
