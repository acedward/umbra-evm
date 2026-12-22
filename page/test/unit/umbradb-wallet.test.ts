// The real UmbraDB in the wallet: the session the page keeps (opened, reused, replaced when UmbraDB forgot it or the
// credentials changed), the kept session reused without sending a credential, the network bind answers, and the
// wallet requests: add, switch (adding on 4902) and watch, with the token's name.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import type { Eip1193 } from '../../src/eip1193.ts';
import type { PageStore } from '../../src/storage.ts';
import { UmbraError, type Credential } from '../../src/umbradb-check.ts';
import { addUmbraNetwork, hostUmbradb, maskedRpcUrl, switchToUmbra, UmbraWallet, watchUmbraTokens, type UmbraToken } from '../../src/umbradb-wallet.ts';

const UPSTREAM = 'https://umbra.example/preview';
const EVM = `0x${'84'.repeat(20)}`;
const PASSPORT: Credential = { source: 'passport', contract: 'aa'.repeat(32), key: 'bb'.repeat(32) };
const TOKEN: Credential = { source: 'oz-cft', contract: 'cc'.repeat(32), key: 'dd'.repeat(32) };
const TOKENS: UmbraToken[] = [
  { address: `0x${'1a'.repeat(20)}`, asset: `shielded:0x${'10'.repeat(32)}`, name: 'Test Shielded Dollar', symbol: 'TSD', decimals: 6 },
  { address: `0x${'f1'.repeat(20)}`, asset: `shielded:0x${'ca'.repeat(32)}`, name: 'Too long', symbol: 'TWELVECHARSX', decimals: 0 },
];

/** A stand-in for UmbraDB behind the page's host: sessions, bind, tokens, close. */
class FakeUmbra {
  sessions = new Map<string, { credentials: unknown; holder?: string }>();
  calls: { route: string; body: Record<string, unknown> }[] = [];
  publicUrl: string | null = UPSTREAM;
  /** When set, sessions/close answers this status (UmbraDB unreachable or failing). */
  closeFails?: number;
  private next = 0;

  readonly fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = String(url);
    if (path === '/host/status') return Response.json({ umbradbUpstream: UPSTREAM });
    const route = path.replace(/^\/umbradb/, '');
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    this.calls.push({ route, body });
    const unknown = () => Response.json({ error: { code: 'unknown-session', message: 'the session is not open: open another' } }, { status: 404 });
    switch (route) {
      case '/holdings/sessions/open': {
        const token = `session${++this.next}`.padEnd(40, 'x');
        this.sessions.set(token, { credentials: body.credentials });
        return Response.json({ token });
      }
      case '/holdings/sessions/close':
        if (this.closeFails) return Response.json({ error: { code: 'upstream', message: 'UmbraDB did not answer' } }, { status: this.closeFails });
        // As UmbraDB: `closed: false` for a session it does not know.
        return Response.json({ closed: this.sessions.delete(String(body.token)) });
      case '/evm-rpc/bind': {
        const s = this.sessions.get(String(body.token));
        if (!s) return unknown();
        s.holder = String(body.address);
        const rpcPath = `/evm-rpc/rpc/${String(body.token)}`;
        return Response.json({
          rpcUrl: this.publicUrl === null ? null : `${this.publicUrl}${rpcPath}`,
          rpcPath,
          chainId: '0x554d4256',
          chainName: 'Midnight Preview (UmbraDB)',
          nativeCurrency: { name: 'Dust', symbol: 'DUST', decimals: 18 },
        });
      }
      case '/evm-rpc/tokens':
        return this.sessions.has(String(body.token)) ? Response.json({ tokens: TOKENS }) : unknown();
      default:
        return Response.json({ error: 'not found' }, { status: 404 });
    }
  };

  opened = () => this.calls.filter((c) => c.route.endsWith('/sessions/open')).length;
  closed = () => this.calls.filter((c) => c.route.endsWith('/sessions/close')).map((c) => c.body.token);
}

/** The records part of the page's store, in memory. */
function memoryStore(): PageStore {
  const records = new Map<string, unknown>();
  return {
    record: async (k: string) => records.get(k),
    setRecord: async (k: string, v: unknown) => void records.set(k, structuredClone(v)),
    delete: async (_store: string, k: string) => void records.delete(k),
  } as unknown as PageStore;
}

/** A wallet that records each request; `fail` answers a method with an EIP-1193 error once. */
function recordingWallet(fail: Record<string, { code: number; message: string }> = {}) {
  const requests: { method: string; params?: unknown }[] = [];
  const provider: Eip1193 = {
    async request(args) {
      requests.push(args);
      const f = fail[args.method];
      if (f) {
        delete fail[args.method];
        throw f;
      }
      return null;
    },
  };
  return { provider, requests };
}

let umbra: FakeUmbra;
const realFetch = globalThis.fetch;
beforeEach(() => {
  umbra = new FakeUmbra();
  globalThis.fetch = umbra.fetch as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

test('opens one session with every credential, as 0x hex, bound to the wallet\'s address, and keeps it', async () => {
  const store = memoryStore();
  const s = await new UmbraWallet(store, UPSTREAM, EVM).session([PASSPORT, TOKEN]);
  assert.equal(s.fresh, true);
  assert.equal(s.opened, true);
  assert.equal(s.network.rpcUrl, `${UPSTREAM}/evm-rpc/rpc/${s.token}`);
  assert.equal(s.network.chainName, 'Midnight Preview (UmbraDB)');
  assert.deepEqual(umbra.calls[0]!.body, { credentials: [
    { source: 'passport', credential: { contract: `0x${PASSPORT.contract}`, key: `0x${PASSPORT.key}` } },
    { source: 'oz-cft', credential: { contract: `0x${TOKEN.contract}`, key: `0x${TOKEN.key}` } },
  ] });
  assert.equal(umbra.sessions.get(s.token)!.holder, EVM);
  assert.deepEqual(await new UmbraWallet(store, UPSTREAM, EVM).kept(), { token: s.token, network: s.network });
  assert.equal(JSON.stringify(await store.record('umbradb-session')).includes(PASSPORT.key), false, 'no key is kept');
});

test('reuses the kept session while UmbraDB knows it and the credentials are the same, in any order', async () => {
  const store = memoryStore();
  const first = await new UmbraWallet(store, UPSTREAM, EVM).session([PASSPORT, TOKEN]);
  const again = await new UmbraWallet(store, UPSTREAM, EVM).session([TOKEN, PASSPORT]);
  assert.deepEqual(again, { ...first, opened: false });
  assert.equal(umbra.opened(), 1);
});

test('current reuses the kept session without sending a credential, and is fresh until the wallet is given its RPC URL', async () => {
  const store = memoryStore();
  const uw = new UmbraWallet(store, UPSTREAM, EVM);
  assert.equal(await uw.current([PASSPORT]), undefined, 'no session kept');
  assert.equal(await uw.keptFor([PASSPORT]), false);
  const opened = await uw.session([PASSPORT, TOKEN]);
  assert.equal(await uw.keptFor([TOKEN, PASSPORT]), true);
  assert.equal(await uw.keptFor([PASSPORT]), false, 'kept for other credentials');
  umbra.calls.length = 0;
  const s = (await uw.current([TOKEN, PASSPORT]))!;
  assert.equal(s.token, opened.token);
  assert.equal(s.opened, false);
  assert.equal(s.fresh, true, 'the wallet was not given this RPC URL yet');
  assert.deepEqual(umbra.calls.map((c) => c.route), ['/evm-rpc/bind'], 'only the session token is sent');
  await uw.addedToWallet(s.network.rpcUrl);
  assert.equal((await uw.current([PASSPORT, TOKEN]))!.fresh, false);
  assert.equal((await uw.session([PASSPORT, TOKEN])).fresh, false, 'session() agrees');
  assert.equal(await uw.current([PASSPORT]), undefined, 'other credentials: no session, and none opened');
  assert.equal(umbra.opened(), 0, 'no session opened since');
  umbra.sessions.clear();
  assert.equal(await uw.current([PASSPORT, TOKEN]), undefined, 'UmbraDB forgot it');
});

test('opens a new session when UmbraDB forgot the kept one', async () => {
  const store = memoryStore();
  const first = await new UmbraWallet(store, UPSTREAM, EVM).session([PASSPORT]);
  umbra.sessions.clear();
  const second = await new UmbraWallet(store, UPSTREAM, EVM).session([PASSPORT]);
  assert.equal(second.fresh, true);
  assert.notEqual(second.token, first.token);
  assert.equal((await new UmbraWallet(store, UPSTREAM, EVM).kept())!.token, second.token);
});

test('a changed credential (a new token, a rotated key) opens a new session and closes the kept one', async () => {
  const store = memoryStore();
  const first = await new UmbraWallet(store, UPSTREAM, EVM).session([PASSPORT]);
  const withToken = await new UmbraWallet(store, UPSTREAM, EVM).session([PASSPORT, TOKEN]);
  assert.equal(withToken.fresh, true);
  assert.deepEqual(umbra.closed(), [first.token]);
  const rotated = await new UmbraWallet(store, UPSTREAM, EVM).session([{ ...PASSPORT, key: 'ee'.repeat(32) }, TOKEN]);
  assert.equal(rotated.fresh, true);
  assert.deepEqual(umbra.closed(), [first.token, withToken.token]);
});

test('a session kept for another UmbraDB or another address is not used', async () => {
  const store = memoryStore();
  await new UmbraWallet(store, UPSTREAM, EVM).session([PASSPORT]);
  assert.equal(await new UmbraWallet(store, 'https://other.example/preprod', EVM).kept(), undefined);
  assert.equal(await new UmbraWallet(store, UPSTREAM, `0x${'99'.repeat(20)}`).kept(), undefined);
  assert.equal((await new UmbraWallet(store, 'https://other.example/preprod', EVM).session([PASSPORT])).fresh, true);
});

test('refuses no credentials, an UmbraDB without publicUrl and an RPC URL MetaMask would refuse', async () => {
  const wallet = new UmbraWallet(memoryStore(), UPSTREAM, EVM);
  await assert.rejects(wallet.session([]), /no account/);
  umbra.publicUrl = null;
  await assert.rejects(wallet.session([PASSPORT]), /publicUrl/);
  umbra.publicUrl = 'http://umbra.example/preview';
  await assert.rejects(wallet.session([PASSPORT]), /not https/);
});

test('the wallet adds the network with the full RPC URL; the log shows it with the token cut', async () => {
  const s = await new UmbraWallet(memoryStore(), UPSTREAM, EVM).session([PASSPORT]);
  const { provider, requests } = recordingWallet();
  await addUmbraNetwork(provider, s);
  assert.deepEqual(requests, [{ method: 'wallet_addEthereumChain', params: [{
    chainId: '0x554d4256', chainName: 'Midnight Preview (UmbraDB)', nativeCurrency: { name: 'Dust', symbol: 'DUST', decimals: 18 }, rpcUrls: [s.network.rpcUrl],
  }] }]);
  assert.equal(maskedRpcUrl(s.network, s.token), `${UPSTREAM}/evm-rpc/rpc/${s.token.slice(0, 4)}…`);
});

test('switching to a chain the wallet does not know (4902) adds the network first; other failures are thrown', async () => {
  const s = await new UmbraWallet(memoryStore(), UPSTREAM, EVM).session([PASSPORT]);
  const known = recordingWallet();
  assert.equal(await switchToUmbra(known.provider, s), false);
  assert.deepEqual(known.requests.map((r) => r.method), ['wallet_switchEthereumChain']);
  const unknown = recordingWallet({ wallet_switchEthereumChain: { code: 4902, message: 'Unrecognized chain ID' } });
  assert.equal(await switchToUmbra(unknown.provider, s), true);
  assert.deepEqual(unknown.requests.map((r) => r.method), ['wallet_switchEthereumChain', 'wallet_addEthereumChain', 'wallet_switchEthereumChain']);
  const broken = recordingWallet({ wallet_switchEthereumChain: { code: -32603, message: 'internal' } });
  await assert.rejects(switchToUmbra(broken.provider, s), /internal/);
});

test('watches each listed token with its name, and skips one MetaMask would refuse without asking', async () => {
  const wallet = new UmbraWallet(memoryStore(), UPSTREAM, EVM);
  const s = await wallet.session([PASSPORT]);
  const tokens = await wallet.tokens(s.token);
  const { provider, requests } = recordingWallet();
  const seen: [string, string | undefined][] = [];
  assert.equal(await watchUmbraTokens(provider, tokens, (t, problem) => seen.push([t.symbol, problem])), 1);
  assert.deepEqual(requests, [{ method: 'wallet_watchAsset', params: { type: 'ERC20', options: {
    address: TOKENS[0]!.address, symbol: 'TSD', decimals: 6, name: 'Test Shielded Dollar',
  } } }]);
  assert.deepEqual(seen, [['TSD', undefined], ['TWELVECHARSX', 'its symbol is not 2 to 11 characters']]);
});

test('reads the UmbraDB the page\'s host forwards to, and none when the host answers no upstream or nothing', async () => {
  assert.deepEqual(await hostUmbradb(), { upstream: UPSTREAM, tee: null });
  assert.equal(await hostUmbradb(async () => Response.json({ umbradbUpstream: null })), null);
  assert.equal(await hostUmbradb(async () => Response.json({ umbradbUpstream: null, umbradbTee: { attestationUrl: 'https://a.example' } })), null, 'an incomplete TEE is none');
  assert.equal(await hostUmbradb(async () => new Response('no', { status: 404 })), null);
  assert.equal(await hostUmbradb(async () => Promise.reject(new Error('offline'))), null);
});

test('ending the session closes it at UmbraDB and forgets it; the next one is new', async () => {
  const store = memoryStore();
  const w = new UmbraWallet(store, UPSTREAM, EVM);
  const s = await w.session([PASSPORT]);
  assert.deepEqual(await w.end(), { token: s.token, network: s.network, closed: true });
  assert.deepEqual(umbra.closed(), [s.token]);
  assert.equal(umbra.sessions.size, 0);
  assert.equal(await w.kept(), undefined);
  assert.equal(await w.end(), undefined, 'nothing kept: nothing to end');
  assert.deepEqual(umbra.closed(), [s.token], 'and UmbraDB is not asked');
  const next = await w.session([PASSPORT]);
  assert.equal(next.fresh, true);
  assert.notEqual(next.token, s.token);
});

test('a session UmbraDB forgot is ended already; one UmbraDB could not close is kept, to try again', async () => {
  const store = memoryStore();
  const w = new UmbraWallet(store, UPSTREAM, EVM);
  const s = await w.session([PASSPORT]);
  umbra.closeFails = 503;
  await assert.rejects(w.end(), (e: Error) => e instanceof UmbraError && e.status === 503);
  assert.deepEqual(await w.kept(), { token: s.token, network: s.network }, 'kept');
  umbra.closeFails = undefined;
  umbra.sessions.clear();
  assert.deepEqual(await w.end(), { token: s.token, network: s.network, closed: false });
  assert.equal(await w.kept(), undefined);
});

test('ending leaves a session kept for another UmbraDB alone', async () => {
  const store = memoryStore();
  await new UmbraWallet(store, UPSTREAM, EVM).session([PASSPORT]);
  assert.equal(await new UmbraWallet(store, 'https://other.example/preprod', EVM).end(), undefined);
  assert.notEqual(await new UmbraWallet(store, UPSTREAM, EVM).kept(), undefined);
  assert.deepEqual(umbra.closed(), []);
});
