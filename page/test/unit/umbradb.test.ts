// The page's UmbraDB client against the mock UmbraDB: API key, registration, amounts, the token list, and the wallet
// actions MetaMask is asked for.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { startMock, type RunningMock } from '../../../mock-umbradb/src/http.ts';
import { CHAIN_ID_HEX } from '../../../mock-umbradb/src/network.ts';
import type { PageStore } from '../../src/storage.ts';
import { CFT_KIND, PASSPORT_KIND, UmbraDb } from '../../src/umbradb.ts';
import { StubWallet } from '../evm-stub.ts';

const CONTRACT = 'ab'.repeat(32);
const VIEWING_KEY = 'cd'.repeat(32);
const COLOR = '1a2b3c4d'.repeat(8);

let mock: RunningMock;
before(async () => {
  mock = await startMock({ host: '127.0.0.1', port: 0, corsOrigin: '*', log: () => {}, now: Date.now });
});
after(() => mock.close());

/** The records part of the page's store, in memory. */
function memoryStore(): PageStore {
  const records = new Map<string, unknown>();
  return {
    record: async (k: string) => records.get(k),
    setRecord: async (k: string, v: unknown) => void records.set(k, structuredClone(v)),
  } as unknown as PageStore;
}

test('issues one API key, registers the account once as passport-c20d05d, and posts its amounts', async () => {
  const stub = StubWallet.random();
  const umbra = new UmbraDb(mock.url, memoryStore());
  const key = await umbra.apiKey();
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(await umbra.apiKey(), key);
  await umbra.register(PASSPORT_KIND, CONTRACT, VIEWING_KEY, stub.address);
  await umbra.register(PASSPORT_KIND, CONTRACT, VIEWING_KEY, stub.address);
  await umbra.postAmounts(PASSPORT_KIND, CONTRACT, VIEWING_KEY, [{ tokenType: COLOR, amount: '5', name: 'Shielded 1a2b3c4d', symbol: 'S1A2B3C', decimals: 0 }]);
  const tokens = await umbra.listTokens(stub.address);
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0]!.kind, PASSPORT_KIND);
  assert.equal(tokens[0]!.tokenType, COLOR);
  assert.equal(tokens[0]!.symbol, 'S1A2B3C');

  // balanceOf through the JSON-RPC the wallet will use reads the posted amount.
  const res = await fetch(umbra.rpcUrl(key), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: tokens[0]!.address, data: `0x70a08231${'0'.repeat(24)}${stub.address.slice(2)}` }, 'latest'] }),
  });
  assert.equal(BigInt(((await res.json()) as { result: string }).result), 5n);
});

test('a new Passport account, which holds nothing yet, registers and posts an empty list', async () => {
  const stub = StubWallet.random();
  const umbra = new UmbraDb(mock.url, memoryStore());
  const contract = 'ef'.repeat(32);
  await umbra.register(PASSPORT_KIND, contract, VIEWING_KEY, stub.address);
  await umbra.postAmounts(PASSPORT_KIND, contract, VIEWING_KEY, []);
  assert.deepEqual(await umbra.listTokens(stub.address), []);
});

test('registers a confidential token account as cft-5442686 with one amount and no token type', async () => {
  assert.equal(CFT_KIND, 'cft-5442686', 'the commit that adds the UmbraCft contract');
  const stub = StubWallet.random();
  const umbra = new UmbraDb(mock.url, memoryStore());
  const token = 'cf'.repeat(32);
  await umbra.register(CFT_KIND, token, VIEWING_KEY, stub.address);
  await umbra.postAmounts(CFT_KIND, token, VIEWING_KEY, [{ tokenType: null, amount: '100000', name: 'Test Dollar', symbol: 'TUSD', decimals: 2 }]);
  const tokens = await umbra.listTokens(stub.address);
  assert.deepEqual(tokens.map((t) => [t.kind, t.contractAddress, t.tokenType, t.symbol, t.decimals]), [[CFT_KIND, token, null, 'TUSD', 2]]);
  const res = await fetch(umbra.rpcUrl(await umbra.apiKey()), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: tokens[0]!.address, data: `0x70a08231${'0'.repeat(24)}${stub.address.slice(2)}` }, 'latest'] }),
  });
  assert.equal(BigInt(((await res.json()) as { result: string }).result), 100_000n);
});

test('Add network and Watch tokens ask the wallet for exactly the three wallet actions, with the mock\'s parameters', async () => {
  const stub = StubWallet.random();
  const umbra = new UmbraDb(mock.url, memoryStore());
  await umbra.register(PASSPORT_KIND, CONTRACT, VIEWING_KEY, stub.address);
  await umbra.postAmounts(PASSPORT_KIND, CONTRACT, VIEWING_KEY, [
    { tokenType: COLOR, amount: '5', name: 'Shielded 1a2b3c4d', symbol: 'S1A2B3C', decimals: 0 },
    { tokenType: 'ee'.repeat(32), amount: '7', name: 'Shielded eeeeeeee', symbol: 'SEEEEEE', decimals: 0 },
  ]);
  await umbra.addNetwork(stub);
  const watched = await umbra.watchTokens(stub, stub.address);
  assert.deepEqual(stub.calls.map((c) => c.method), ['wallet_addEthereumChain', 'wallet_switchEthereumChain', 'wallet_watchAsset', 'wallet_watchAsset']);
  const [add] = stub.calls[0]!.params as { chainId: string; rpcUrls: string[] }[];
  assert.equal(add!.chainId, CHAIN_ID_HEX);
  assert.equal(add!.rpcUrls[0], umbra.rpcUrl(await umbra.apiKey()));
  assert.deepEqual(stub.calls[1]!.params, [{ chainId: CHAIN_ID_HEX }]);
  const assets = stub.calls.slice(2).map((c) => (c.params as { type: string; options: { symbol: string; decimals: number; address: string } }));
  assert.deepEqual(assets.map((a) => [a.type, a.options.symbol, a.options.decimals]).sort(), [['ERC20', 'S1A2B3C', 0], ['ERC20', 'SEEEEEE', 0]]);
  assert.deepEqual(assets.map((a) => a.options.address).sort(), watched.map((t) => t.address).sort());
  assert.equal(stub.count('eth_sendTransaction'), 0);
});
