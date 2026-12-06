// The JSON-RPC over HTTP: the reads MetaMask calls on a custom network, ERC-20 views, refusals and errors.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { CHAIN_ID, CHAIN_ID_HEX, LIST_TOKENS_METHOD } from '../src/network.ts';
import { REFUSED_CODE } from '../src/rpc.ts';
import { tokenAddress } from '../src/store.ts';
import {
  ALICE,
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
  startTestMock,
  type TestMock,
} from './helpers.ts';

describe('JSON-RPC', () => {
  let mock: TestMock;
  let apiKey: string;
  const cftToken = tokenAddress(CFT_CONTRACT, null);

  before(async () => {
    mock = await startTestMock();
    apiKey = await issueApiKey(mock);
    assert.equal((await post(mock, '/registrations', [CFT_KIND, CFT_CONTRACT, CFT_VIEWING_KEY, apiKey, ALICE])).status, 201);
    assert.equal((await post(mock, '/mock/amounts', CFT_AMOUNTS)).status, 200);
  });
  after(() => mock.close());

  it('answers the made-up chain id in both forms', async () => {
    assert.equal((await rpc(mock, apiKey, 'eth_chainId')).result, CHAIN_ID_HEX);
    assert.equal(CHAIN_ID_HEX, '0x554d4252');
    assert.equal((await rpc(mock, apiKey, 'net_version')).result, String(CHAIN_ID));
  });

  it('advances the block number with the clock, so MetaMask\'s per-block cache refreshes', async () => {
    const first = BigInt((await rpc(mock, apiKey, 'eth_blockNumber')).result);
    mock.advance(20_000);
    const second = BigInt((await rpc(mock, apiKey, 'eth_blockNumber')).result);
    assert.equal(second - first, 20n);
  });

  it('serves the latest block, a past block by number, and null for a future one', async () => {
    const latest = (await rpc(mock, apiKey, 'eth_getBlockByNumber', ['latest', false])).result;
    assert.equal(latest.number, (await rpc(mock, apiKey, 'eth_blockNumber')).result);
    assert.match(latest.hash, /^0x[0-9a-f]{64}$/);
    assert.equal(latest.baseFeePerGas, undefined, 'a legacy-fee network');
    assert.match(latest.gasLimit, /^0x[0-9a-f]+$/);
    assert.deepEqual(latest.transactions, []);
    const parent = (await rpc(mock, apiKey, 'eth_getBlockByNumber', [`0x${(BigInt(latest.number) - 1n).toString(16)}`, false])).result;
    assert.equal(parent.hash, latest.parentHash);
    assert.equal(BigInt(latest.timestamp) - BigInt(parent.timestamp), 1n);
    const future = await rpc(mock, apiKey, 'eth_getBlockByNumber', [`0x${(BigInt(latest.number) + 100n).toString(16)}`, false]);
    assert.equal(future.result, null);
    assert.equal((await rpc(mock, apiKey, 'eth_getBlockByNumber', ['nonsense', false])).error.code, -32602);
  });

  it('answers a native balance, a nonce and a gas price of zero', async () => {
    assert.equal((await rpc(mock, apiKey, 'eth_getBalance', [ALICE, 'latest'])).result, '0x0');
    assert.equal((await rpc(mock, apiKey, 'eth_getTransactionCount', [ALICE, 'latest'])).result, '0x0');
    assert.equal((await rpc(mock, apiKey, 'eth_gasPrice')).result, '0x0');
    assert.equal((await rpc(mock, apiKey, 'eth_getBalance', ['0x12', 'latest'])).error.code, -32602);
  });

  it('answers non-empty code for a token address and empty code elsewhere', async () => {
    const code = (await rpc(mock, apiKey, 'eth_getCode', [cftToken, 'latest'])).result;
    assert.match(code, /^0x[0-9a-f]{2,}$/);
    assert.equal((await rpc(mock, apiKey, 'eth_getCode', [ALICE, 'latest'])).result, '0x');
  });

  it('answers name, symbol, decimals and balanceOf, ABI-encoded, at any block tag', async () => {
    const call = (data: string, block = 'latest') => rpc(mock, apiKey, 'eth_call', [{ to: cftToken, data }, block]);
    const story = Buffer.from('Story Token').toString('hex');
    assert.equal(
      (await call('0x06fdde03')).result,
      `0x${'20'.padStart(64, '0')}${'0b'.padStart(64, '0')}${story.padEnd(64, '0')}`,
    );
    const symbol = Buffer.from('STORY').toString('hex');
    assert.equal((await call('0x95d89b41')).result, `0x${'20'.padStart(64, '0')}${'05'.padStart(64, '0')}${symbol.padEnd(64, '0')}`);
    assert.equal((await call('0x313ce567')).result, `0x${'2'.padStart(64, '0')}`);
    assert.equal(BigInt((await call(balanceOfData(ALICE))).result), 97500n);
    const block = (await rpc(mock, apiKey, 'eth_blockNumber')).result;
    assert.equal(BigInt((await call(balanceOfData(ALICE), block)).result), 97500n, 'MetaMask rewrites latest to a number');
    const viaInput = await rpc(mock, apiKey, 'eth_call', [{ to: cftToken, input: balanceOfData(ALICE) }, 'latest']);
    assert.equal(BigInt(viaInput.result), 97500n, 'the newer "input" field');
  });

  it('answers supportsInterface with false, so MetaMask sees neither ERC-721 nor ERC-1155', async () => {
    for (const interfaceId of ['80ac58cd', 'd9b67a26']) {
      const data = `0x01ffc9a7${interfaceId.padEnd(64, '0')}`;
      assert.equal(BigInt((await rpc(mock, apiKey, 'eth_call', [{ to: cftToken, data }, 'latest'])).result), 0n);
    }
  });

  it('reverts an unknown selector on a token, and returns empty data for an address without code', async () => {
    const reverted = await rpc(mock, apiKey, 'eth_call', [{ to: cftToken, data: '0x18160ddd' }, 'latest']);
    assert.deepEqual(reverted.error, { code: 3, message: 'execution reverted', data: '0x' });
    const malformed = await rpc(mock, apiKey, 'eth_call', [{ to: cftToken, data: '0x70a08231ff' }, 'latest']);
    assert.equal(malformed.error.code, 3);
    assert.equal((await rpc(mock, apiKey, 'eth_call', [{ to: ALICE, data: '0x06fdde03' }, 'latest'])).result, '0x');
    assert.equal((await rpc(mock, apiKey, 'eth_call', [{ data: '0x06fdde03' }, 'latest'])).error.code, -32602);
  });

  it('refuses every sending and signing method with one error code', async () => {
    const refused = [
      'eth_sendRawTransaction',
      'eth_sendTransaction',
      'eth_sign',
      'eth_signTransaction',
      'eth_signTypedData_v4',
      'personal_sign',
      'eth_estimateGas',
      'eth_createAccessList',
      'eth_sendUserOperation',
      'wallet_sendCalls',
    ];
    for (const method of refused) {
      const { error } = await rpc(mock, apiKey, method, ['0x00']);
      assert.equal(error.code, REFUSED_CODE, method);
      assert.match(error.message, /no spend or signing methods/, method);
    }
  });

  it('answers an unknown method with "method not found"', async () => {
    assert.equal((await rpc(mock, apiKey, 'eth_getLogs', [{}])).error.code, -32601);
  });

  it('serves a batch, skips notifications, and reports malformed requests', async () => {
    const batch = await post(mock, `/?api-key=${apiKey}`, [
      { jsonrpc: '2.0', id: 'a', method: 'eth_chainId' },
      { jsonrpc: '2.0', method: 'eth_blockNumber' },
      { jsonrpc: '2.0', id: 'c', method: 'eth_sendRawTransaction', params: ['0x00'] },
    ]);
    assert.equal(batch.status, 200);
    assert.deepEqual(batch.json.map((r: any) => r.id), ['a', 'c']);
    assert.equal(batch.json[1].error.code, REFUSED_CODE);
    const notification = await post(mock, `/?api-key=${apiKey}`, { jsonrpc: '2.0', method: 'eth_chainId' });
    assert.equal(notification.status, 204);
    assert.equal((await post(mock, `/?api-key=${apiKey}`, [])).json.error.code, -32600);
    assert.equal((await post(mock, `/?api-key=${apiKey}`, { id: 1, method: 'eth_chainId' })).json.error.code, -32600);
    const byName = await post(mock, `/?api-key=${apiKey}`, { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: {} });
    assert.equal(byName.json.error.code, -32602);
    const parse = await fetch(`${mock.url}/?api-key=${apiKey}`, { method: 'POST', body: '{"jsonrpc":' });
    assert.equal(((await parse.json()) as any).error.code, -32700);
  });

  it('answers 401 without an issued api key, and 405 to GET', async () => {
    for (const path of ['/', '/?api-key=', '/?api-key=never-issued']) {
      const { status, json } = await post(mock, path, { jsonrpc: '2.0', id: 1, method: 'eth_chainId' });
      assert.equal(status, 401, path);
      assert.equal(json.error.code, -32001);
    }
    assert.equal((await fetch(`${mock.url}/?api-key=${apiKey}`)).status, 405);
  });

  it('lists the private tokens of the request\'s api key, optionally for one holder', async () => {
    assert.equal((await post(mock, '/registrations', [PASSPORT_KIND, PASSPORT_CONTRACT, PASSPORT_VIEWING_KEY, apiKey, ALICE])).status, 201);
    assert.equal((await post(mock, '/mock/amounts', PASSPORT_AMOUNTS)).status, 200);
    const listed = (await rpc(mock, apiKey, LIST_TOKENS_METHOD, [ALICE])).result;
    assert.deepEqual(
      listed.map((t: any) => [t.address, t.kind, t.tokenType, t.symbol, t.decimals, t.evmAddress]).sort(),
      [
        [tokenAddress(CFT_CONTRACT, null), CFT_KIND, null, 'STORY', 2, ALICE],
        [tokenAddress(PASSPORT_CONTRACT, TOKEN_TYPE_A), PASSPORT_KIND, TOKEN_TYPE_A, 'SHA', 0, ALICE],
        [tokenAddress(PASSPORT_CONTRACT, TOKEN_TYPE_B), PASSPORT_KIND, TOKEN_TYPE_B, 'SHB', 6, ALICE],
      ].sort(),
    );
    assert.equal(JSON.stringify(listed).includes(CFT_VIEWING_KEY), false, 'no viewing key in the list');
    assert.deepEqual((await rpc(mock, apiKey, LIST_TOKENS_METHOD)).result.length, 3);
    const otherKey = await issueApiKey(mock);
    assert.deepEqual((await rpc(mock, otherKey, LIST_TOKENS_METHOD)).result, []);
  });
});

describe('token addresses', () => {
  it('are the last 20 bytes of SHA-256 over the tag, the contract address and the token type', () => {
    const expected = (...parts: Buffer[]) =>
      `0x${createHash('sha256').update(Buffer.concat([Buffer.from('mock-umbradb:token:v1'), ...parts])).digest('hex').slice(24)}`;
    assert.equal(tokenAddress(CFT_CONTRACT, null), expected(Buffer.from(CFT_CONTRACT, 'hex')));
    assert.equal(
      tokenAddress(PASSPORT_CONTRACT, TOKEN_TYPE_A),
      expected(Buffer.from(PASSPORT_CONTRACT, 'hex'), Buffer.from(TOKEN_TYPE_A, 'hex')),
    );
    assert.match(tokenAddress(CFT_CONTRACT, null), /^0x[0-9a-f]{40}$/);
    assert.notEqual(tokenAddress(PASSPORT_CONTRACT, TOKEN_TYPE_A), tokenAddress(PASSPORT_CONTRACT, TOKEN_TYPE_B));
  });
});
