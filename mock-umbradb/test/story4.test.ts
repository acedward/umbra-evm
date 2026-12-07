// Spec user story 4 against fixed amounts, through raw HTTP and through a JSON-RPC client (viem), as a wallet reads.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createPublicClient, createWalletClient, defineChain, erc20Abi, http, MethodNotSupportedRpcError } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { CHAIN_ID, CHAIN_NAME, NATIVE_CURRENCY } from '../src/network.ts';
import { REFUSED_CODE } from '../src/rpc.ts';
import { tokenAddress } from '../src/store.ts';
import {
  ALICE,
  BOB,
  CFT_AMOUNTS,
  CFT_CONTRACT,
  CFT_KIND,
  CFT_VIEWING_KEY,
  PASSPORT_AMOUNTS,
  PASSPORT_CONTRACT,
  PASSPORT_KIND,
  PASSPORT_VIEWING_KEY,
  TOKEN_TYPE_A,
  TOKEN_TYPE_B,
  balanceOfData,
  issueApiKey,
  post,
  rpc,
  rpcUrl,
  startTestMock,
  type TestMock,
} from './helpers.ts';

const cftToken = tokenAddress(CFT_CONTRACT, null);
const passportTokenA = tokenAddress(PASSPORT_CONTRACT, TOKEN_TYPE_A);
const passportTokenB = tokenAddress(PASSPORT_CONTRACT, TOKEN_TYPE_B);

async function balanceOf(mock: TestMock, apiKey: string, token: string, holder: string): Promise<bigint> {
  const response = await rpc(mock, apiKey, 'eth_call', [{ to: token, data: balanceOfData(holder) }, 'latest']);
  return BigInt(response.result);
}

describe('story 4: balances in MetaMask through the JSON-RPC', () => {
  let mock: TestMock;
  let apiKey: string;

  before(async () => {
    mock = await startTestMock();
  });
  after(() => mock.close());

  it('scenario 1: with no API key, asking for one returns a new key', async () => {
    const first = await post(mock, '/api-keys');
    const second = await post(mock, '/api-keys');
    assert.equal(first.status, 201);
    assert.match(first.json.apiKey, /^[0-9a-f]{64}$/);
    assert.notEqual(first.json.apiKey, second.json.apiKey);
    apiKey = first.json.apiKey;
  });

  it('scenario 2: a "cft-<version>" registration is stored with its version, and balanceOf on the token address returns the CFT amount', async () => {
    const registered = await post(mock, '/registrations', [CFT_KIND, CFT_CONTRACT, CFT_VIEWING_KEY, apiKey, ALICE]);
    assert.equal(registered.status, 201);
    assert.deepEqual(registered.json, {
      created: true,
      registration: { kind: CFT_KIND, version: '5442686', contractAddress: CFT_CONTRACT, evmAddress: ALICE },
    });
    const posted = await post(mock, '/mock/amounts', CFT_AMOUNTS);
    assert.equal(posted.status, 200);
    assert.equal(posted.headers.get('x-mock-only'), 'true');
    assert.equal(posted.json.mockOnly, true);
    assert.equal(posted.json.tokens[0].address, cftToken);
    assert.equal(await balanceOf(mock, apiKey, cftToken, ALICE), 97500n);
  });

  it('scenario 3 (server side): a "passport-<version>" registration answers one balance per token type', async () => {
    assert.equal((await post(mock, '/registrations', [PASSPORT_KIND, PASSPORT_CONTRACT, PASSPORT_VIEWING_KEY, apiKey, ALICE])).status, 201);
    assert.equal((await post(mock, '/mock/amounts', PASSPORT_AMOUNTS)).status, 200);
    assert.equal(await balanceOf(mock, apiKey, passportTokenA, ALICE), 3n);
    assert.equal(await balanceOf(mock, apiKey, passportTokenB, ALICE), 1000000n);
  });

  it('scenario 4: another API key, or another wallet address, reads zero', async () => {
    const otherKey = await issueApiKey(mock);
    for (const token of [cftToken, passportTokenA, passportTokenB]) {
      assert.equal(await balanceOf(mock, otherKey, token, ALICE), 0n, `other key, ${token}`);
      assert.equal(await balanceOf(mock, apiKey, token, BOB), 0n, `other address, ${token}`);
    }
    // Bob registered under another key with Bob's address does not open Alice's balance under that key.
    assert.equal((await post(mock, '/registrations', [CFT_KIND, CFT_CONTRACT, CFT_VIEWING_KEY, otherKey, BOB])).status, 201);
    assert.equal(await balanceOf(mock, otherKey, cftToken, ALICE), 0n);
    assert.equal(await balanceOf(mock, otherKey, cftToken, BOB), 97500n, 'the same viewing key reveals the same amount');
    assert.equal(await balanceOf(mock, apiKey, cftToken, BOB), 0n);
  });

  it('scenario 5: the endpoint refuses to send; it has no spend methods', async () => {
    for (const method of ['eth_sendRawTransaction', 'eth_sendTransaction']) {
      const { error } = await rpc(mock, apiKey, method, ['0x02']);
      assert.equal(error.code, REFUSED_CODE, method);
    }
  });

  it('a new snapshot of amounts replaces the old one', async () => {
    await post(mock, '/mock/amounts', { ...CFT_AMOUNTS, tokens: [{ ...CFT_AMOUNTS.tokens[0], amount: '95000' }] });
    assert.equal(await balanceOf(mock, apiKey, cftToken, ALICE), 95000n);
    await post(mock, '/mock/amounts', CFT_AMOUNTS);
    assert.equal(await balanceOf(mock, apiKey, cftToken, ALICE), 97500n);
  });
});

describe('story 4 through a JSON-RPC client (viem)', () => {
  let mock: TestMock;
  let apiKey: string;
  let otherKey: string;
  const chainFor = (url: string) =>
    defineChain({ id: CHAIN_ID, name: CHAIN_NAME, nativeCurrency: NATIVE_CURRENCY, rpcUrls: { default: { http: [url] } } });
  const clientFor = (key: string) => {
    const url = rpcUrl(mock, key);
    return createPublicClient({ chain: chainFor(url), transport: http(url, { retryCount: 0 }) });
  };

  before(async () => {
    mock = await startTestMock();
    apiKey = await issueApiKey(mock);
    otherKey = await issueApiKey(mock);
    await post(mock, '/registrations', [CFT_KIND, CFT_CONTRACT, CFT_VIEWING_KEY, apiKey, ALICE]);
    await post(mock, '/registrations', [PASSPORT_KIND, PASSPORT_CONTRACT, PASSPORT_VIEWING_KEY, apiKey, ALICE]);
    await post(mock, '/mock/amounts', CFT_AMOUNTS);
    await post(mock, '/mock/amounts', PASSPORT_AMOUNTS);
  });
  after(() => mock.close());

  it('reads the network as a wallet does: chain id, block number, latest block, native balance', async () => {
    const client = clientFor(apiKey);
    assert.equal(await client.getChainId(), CHAIN_ID);
    const number = await client.getBlockNumber({ cacheTime: 0 });
    const block = await client.getBlock();
    assert.equal(block.number, number);
    assert.equal(block.baseFeePerGas, null);
    assert.equal(await client.getBalance({ address: ALICE }), 0n);
    assert.equal(await client.getTransactionCount({ address: ALICE }), 0);
  });

  it('reads name, symbol, decimals and balanceOf for a registered pair and gets the posted amounts', async () => {
    const client = clientFor(apiKey);
    const read = (address: `0x${string}`, functionName: 'name' | 'symbol' | 'decimals') =>
      client.readContract({ address, abi: erc20Abi, functionName });
    const balance = (address: `0x${string}`, holder: `0x${string}`) =>
      client.readContract({ address, abi: erc20Abi, functionName: 'balanceOf', args: [holder] });
    assert.equal(await read(cftToken as `0x${string}`, 'name'), 'Story Token');
    assert.equal(await read(cftToken as `0x${string}`, 'symbol'), 'STORY');
    assert.equal(await read(cftToken as `0x${string}`, 'decimals'), 2);
    assert.equal(await balance(cftToken as `0x${string}`, ALICE), 97500n);
    assert.equal(await read(passportTokenB as `0x${string}`, 'symbol'), 'SHB');
    assert.equal(await read(passportTokenB as `0x${string}`, 'decimals'), 6);
    assert.equal(await balance(passportTokenA as `0x${string}`, ALICE), 3n);
    assert.equal(await balance(passportTokenB as `0x${string}`, ALICE), 1000000n);
    assert.ok((await client.getCode({ address: cftToken as `0x${string}` }))?.length);
  });

  it('another API key, or another address, reads 0', async () => {
    const other = clientFor(otherKey);
    const own = clientFor(apiKey);
    for (const token of [cftToken, passportTokenA, passportTokenB] as `0x${string}`[]) {
      assert.equal(await other.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [ALICE] }), 0n);
      assert.equal(await own.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [BOB] }), 0n);
    }
  });

  it('eth_sendRawTransaction is refused, with a transaction signed for the made-up chain', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const url = rpcUrl(mock, apiKey);
    const wallet = createWalletClient({ account, chain: chainFor(url), transport: http(url, { retryCount: 0 }) });
    const serializedTransaction = await account.signTransaction({
      chainId: CHAIN_ID,
      type: 'legacy',
      to: BOB,
      value: 0n,
      gas: 21000n,
      gasPrice: 0n,
      nonce: 0,
    });
    await assert.rejects(wallet.sendRawTransaction({ serializedTransaction }), (error: unknown) => {
      const cause = (error as { walk: (fn: (e: unknown) => boolean) => unknown }).walk(
        (e) => e instanceof MethodNotSupportedRpcError,
      ) as MethodNotSupportedRpcError | null;
      assert.ok(cause, String(error));
      assert.equal(cause.code, REFUSED_CODE);
      return true;
    });
  });
});
