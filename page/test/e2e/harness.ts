// The browser tests' harness: the page's host in this process, stand-ins for the relay, the proof server and the
// indexer that record every request, Chromium (Playwright) with the EIP-1193 stub injected, and dumps of what the
// page sent and stored.
//
// Settings (environment):
//   PASSPORT_DIR     the Passport build (circuit files, and the compiled contract for the Node side)
//   CFT_DIR          the UmbraCft build (its circuit files are served under /zk/cft/ when set)
//   PAGE_HOST_DIST   the built page (default page/dist)
//   CHROMIUM_PATH    a Chromium or headless-shell binary (default: Playwright's headless shell, else /usr/bin/chromium)
//   E2E_SECRETS_ENV_FILE  a KEY=value file whose mnemonics and project ids must never appear in what the page sends
//                    or stores (optional; read by the tests only, never printed)

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from './playwright.ts';

import { loadConfig } from '../../host/src/config.ts';
import { createPageHost, listen, type PageHost } from '../../host/src/server.ts';
import type { Settings } from '../../src/settings.ts';
import { browserStubScript, type StubWallet } from '../evm-stub.ts';

const PAGE_DIR = resolve(fileURLToPath(new URL('../..', import.meta.url)));

export function chromiumPath(): string {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const cache = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(cache)) {
    for (const d of readdirSync(cache).filter((n) => n.startsWith('chromium_headless_shell-')).sort().reverse()) {
      const bin = join(cache, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
      if (existsSync(bin)) return bin;
    }
  }
  return '/usr/bin/chromium';
}

export interface RunningHost {
  host: PageHost;
  url: string;
  log: string[];
  /** When each `log` line was written (ms since the epoch). */
  logAt: number[];
  close(): Promise<void>;
}

/** The page's host on a free loopback port; `env` adds or overrides its settings. */
export async function startHost(env: Record<string, string> = {}): Promise<RunningHost> {
  const passportDir = process.env.PASSPORT_DIR;
  if (!passportDir) throw new Error('set PASSPORT_DIR to the Passport build');
  const config = loadConfig({
    PASSPORT_DIR: passportDir,
    ...(process.env.CFT_DIR ? { CFT_DIR: process.env.CFT_DIR } : {}),
    PAGE_HOST_DIST: process.env.PAGE_HOST_DIST || join(PAGE_DIR, 'dist'),
    PAGE_HOST_PORT: '0',
    ...env,
  });
  if (!existsSync(join(config.distDir, 'index.html'))) throw new Error(`no built page in ${config.distDir}: run the build first`);
  const log: string[] = [];
  const logAt: number[] = [];
  const host = createPageHost(config, (line) => {
    log.push(line);
    logAt.push(Date.now());
  });
  await listen(host, config);
  return { host, url: host.origin(), log, logAt, close: () => host.close() };
}

export interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
  at: number;
}

export interface StandIn {
  url: string;
  port: number;
  seen: Seen[];
  /** The requests other than CORS preflights, as `METHOD /path`. */
  calls(): string[];
  close(): Promise<void>;
}

/** An HTTP server on a free loopback port that records every request and answers with `answer`. */
export async function standIn(answer: (req: Seen, res: ServerResponse) => void): Promise<StandIn> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const s: Seen = { method: req.method!, path: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString(), at: Date.now() };
      seen.push(s);
      res.setHeader('access-control-allow-origin', '*');
      if (req.method === 'OPTIONS') {
        res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
        res.setHeader('access-control-allow-headers', 'authorization, content-type');
        res.writeHead(204).end();
        return;
      }
      answer(s, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    seen,
    calls: () => seen.filter((s) => s.method !== 'OPTIONS').map((s) => `${s.method} ${s.path.split('?')[0]}`),
    close: () =>
      new Promise((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

/** A relay that is synced and refuses to balance or submit (a test that reaches it has gone too far). */
export function relayStandIn(): Promise<StandIn> {
  return standIn((req, res) => {
    if (req.method === 'GET' && req.path === '/status') return json(res, 200, { synced: true, networkId: 'preprod', balances: { dust: '1.0' } });
    json(res, 503, { error: 'stand-in relay: no balancing in this test' });
  });
}

/** A proof server that answers `/version` and refuses to prove. */
export function proofServerStandIn(): Promise<StandIn> {
  return standIn((req, res) => {
    if (req.method === 'GET' && req.path === '/version') return void res.writeHead(200, { 'content-type': 'text/plain' }).end('9.0.2');
    json(res, 500, { error: 'stand-in proof server: no proofs in this test' });
  });
}

/** A port nothing listens on. */
export async function closedPort(): Promise<number> {
  const s = await standIn((_req, res) => void res.end());
  const port = s.port;
  await s.close();
  return port;
}

export interface BrowserRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  at: number;
}

export interface OpenPage {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  requests: BrowserRequest[];
  wsSent: string[];
  consoleErrors: string[];
  close(): Promise<void>;
}

/**
 * Chromium on the page, with `stub` as `window.ethereum` and `settings` stored before the first load; `prepare` runs on
 * the browser context before the page opens (routes, for example).
 */
export async function openPage(url: string, stub: StubWallet, settings?: Partial<Settings>, prepare?: (context: BrowserContext) => Promise<unknown>): Promise<OpenPage> {
  const browser = await chromium.launch({ executablePath: chromiumPath() });
  const context = await browser.newContext();
  const requests: BrowserRequest[] = [];
  const wsSent: string[] = [];
  const consoleErrors: string[] = [];
  context.on('request', (r) => {
    let body = '';
    try {
      body = r.postData() ?? '';
    } catch {
      body = '(binary body)';
    }
    requests.push({ url: r.url(), method: r.method(), headers: r.headers(), body, at: Date.now() });
  });
  await context.exposeFunction('__evmRequest', (method: string, params: string) => stub.answer(method, params));
  await context.addInitScript(browserStubScript);
  if (settings) {
    // As the user's own values, over whatever the host gives: the page keeps those that differ from the site's.
    const value = JSON.stringify({ proofServer: 'http://localhost:6300', relayUrl: '', networkId: 'preprod', ...settings });
    await context.addInitScript(`if (!localStorage.getItem('umbra-evm:my-settings')) localStorage.setItem('umbra-evm:my-settings', ${JSON.stringify(value)});`);
  }
  await prepare?.(context);
  const page = await context.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
  page.on('websocket', (ws) => ws.on('framesent', (f) => wsSent.push(String(f.payload))));
  await page.goto(url);
  await page.waitForSelector('body[data-ready="true"]', { timeout: 120_000 });
  return { browser, context, page, requests, wsSent, consoleErrors, close: () => browser.close() };
}

/** Waits until the operation card has finished (its state reads `done`) or stopped (an error shown). */
export async function opOutcome(page: Page, timeout = 300_000): Promise<{ state: string; error: string; docker: string }> {
  await page.waitForFunction(() => {
    const state = document.getElementById('opState')?.textContent;
    return state === 'done' || state === 'stopped' || ['startErr', 'actErr', 'cftErr', 'evmErr'].some((id) => !document.getElementById(id)!.hidden);
  }, undefined, { timeout });
  return page.evaluate(() => ({
    state: document.getElementById('opState')!.textContent ?? '',
    error: [document.getElementById('opErr'), document.getElementById('startErr'), document.getElementById('actErr'), document.getElementById('cftErr'), document.getElementById('evmErr')]
      .filter((e) => e && !e.hidden)
      .map((e) => e!.textContent)
      .join(' | '),
    docker: document.getElementById('opDocker')!.hidden ? '' : document.getElementById('opDockerLine')!.textContent ?? '',
  }));
}

/** Everything the page keeps in the browser: localStorage, sessionStorage and every IndexedDB store, as JSON text. */
export function dumpStorage(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const req = <T>(r: IDBRequest<T>) => new Promise<T>((ok, no) => {
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    const out: Record<string, unknown> = { local: { ...localStorage }, session: { ...sessionStorage }, idb: {} };
    for (const { name } of await indexedDB.databases()) {
      if (!name) continue;
      const db = await req(indexedDB.open(name));
      const stores: Record<string, unknown> = {};
      for (const store of Array.from(db.objectStoreNames)) {
        const os = db.transaction(store, 'readonly').objectStore(store);
        const [keys, values] = [await req(os.getAllKeys()), await req(db.transaction(store, 'readonly').objectStore(store).getAll())];
        stores[store] = keys.map((k, i) => [String(k), values[i]]);
      }
      db.close();
      (out.idb as Record<string, unknown>)[name] = stores;
    }
    return JSON.stringify(out, (_k, v) => {
      if (typeof v === 'bigint') return v.toString();
      if (v instanceof Uint8Array) return Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('');
      return v;
    });
  });
}

/** The page's records of one MetaMask address (the `records` store), keyed by record name. */
export async function records(page: Page, evmAddress: string): Promise<Record<string, unknown>> {
  const all = JSON.parse(await dumpStorage(page)) as { idb: Record<string, { records?: [string, unknown][] }> };
  return Object.fromEntries(all.idb[`umbra-evm:${evmAddress.toLowerCase()}`]?.records ?? []);
}

/** The full value an element shows in short form (its `.short` data-full), or the element's text when it shows none. */
export async function fullValue(page: Page, selector: string): Promise<string> {
  return page.$eval(selector, (e) => (e.querySelector('.short') as HTMLElement | null)?.dataset.full ?? (e.textContent ?? '').trim());
}

/** Waits until element `id` shows `value` (in short form, with `value` as its full value). */
export async function waitForFullValue(page: Page, id: string, value: string, timeout: number): Promise<void> {
  await page.waitForFunction(
    ([i, v]) => {
      const e = document.getElementById(i!);
      return ((e?.querySelector('.short') as HTMLElement | null)?.dataset.full ?? (e?.textContent ?? '').trim()) === v;
    },
    [id, value],
    { timeout },
  );
}

// ── Secrets (read by the test program only; never printed) ─────────────────

const SECRETS = process.env.E2E_SECRETS_ENV_FILE?.trim() ?? '';

/** Whether the wallet secrets file is set and present. */
export const hasSecrets = (): boolean => SECRETS !== '' && existsSync(SECRETS);

export function secretValue(name: string): string | undefined {
  if (!hasSecrets()) return undefined;
  for (const line of readFileSync(SECRETS, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    const [k, ...rest] = t.split('=');
    if (k!.replace('export ', '').trim() === name) return rest.join('=').trim().replace(/^["']|["']$/g, '');
  }
  return undefined;
}

/** Every three-word slice of each mnemonic, and every project id, of the secrets file. */
export function secretNeedles(): RegExp[] {
  if (!hasSecrets()) return [];
  const needles: RegExp[] = [];
  for (const line of readFileSync(SECRETS, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    const [k, ...rest] = t.split('=');
    const name = k!.replace('export ', '').trim();
    const value = rest.join('=').trim().replace(/^["']|["']$/g, '');
    if (name.includes('MNEMONIC')) {
      const words = value.split(/\s+/);
      for (let i = 0; i + 3 <= words.length; i++) needles.push(new RegExp(words.slice(i, i + 3).join('\\W+'), 'i'));
    } else if (name.includes('PROJECT_ID') && value.length >= 8) {
      needles.push(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    }
  }
  return needles;
}

/** How many of `needles` occur in `text` (a count only, never which). */
export const hits = (needles: RegExp[], text: string): number => needles.filter((n) => n.test(text)).length;

/** Everything the browser sent: request URLs, headers and bodies, and WebSocket frames. */
export function sentText(o: OpenPage): string {
  return [...o.requests.map((r) => `${r.method} ${r.url}\n${JSON.stringify(r.headers)}\n${r.body}`), ...o.wsSent].join('\n');
}

// ── Pacing and timing of indexer requests ──────────────────────────────────

/**
 * Holds the page's indexer POSTs so that at most `perSecond` start in any one-second window (a test against a shared
 * upstream). Subscriptions are not held; their openings are counted from the host's log.
 */
export async function paceIndexer(context: BrowserContext, perSecond: number): Promise<void> {
  const started: number[] = [];
  let queue = Promise.resolve();
  await context.route('**/indexer', (route) => {
    queue = queue.then(async () => {
      for (;;) {
        const now = Date.now();
        while (started.length && now - started[0]! >= 1000) started.shift();
        if (started.length < perSecond) break;
        await new Promise((r) => setTimeout(r, 1000 - (now - started[0]!) + 5));
      }
      started.push(Date.now());
    });
    return queue.then(() => route.continue());
  });
}

/** When the host started each upstream indexer request (POSTs from their logged duration; subscriptions when opened). */
export function upstreamStarts(h: RunningHost): number[] {
  const out: number[] = [];
  h.log.forEach((line, i) => {
    const post = /^indexer \S+ (?:\d+|failed after) (\d+) ms$/.exec(line);
    if (post) out.push(h.logAt[i]! - Number(post[1]));
    else if (line === 'indexer subscription opened') out.push(h.logAt[i]!);
  });
  return out.sort((a, b) => a - b);
}

/** The most of `times` (ms) that fall in any window of `windowMs`. */
export function mostInWindow(times: number[], windowMs = 1000): number {
  let most = 0;
  for (let i = 0, j = 0; j < times.length; j++) {
    while (times[j]! - times[i]! >= windowMs) i++;
    most = Math.max(most, j - i + 1);
  }
  return most;
}
