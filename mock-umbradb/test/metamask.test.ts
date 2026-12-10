// The page's MetaMask parameters, checked against MetaMask's documented shapes (its OpenRPC spec, in
// fixtures/metamask-openrpc.json) and against the rules MetaMask enforces at run time.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { addEthereumChainParams, rpcUrlFor, switchEthereumChainParams, watchAssetParams } from '../src/metamask.ts';
import { CHAIN_ID_HEX, LIST_TOKENS_METHOD } from '../src/network.ts';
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
  issueApiKey,
  post,
  rpc,
  startTestMock,
  type TestMock,
} from './helpers.ts';

const spec = JSON.parse(readFileSync(new URL('./fixtures/metamask-openrpc.json', import.meta.url), 'utf8'));

// ── A validator for the JSON-schema keywords the spec's fragments use ───────────────────────────────────────────

type Schema = Record<string, any>;

function resolve(schema: Schema): Schema {
  const ref: string | undefined = schema.$ref;
  return ref ? spec.components.schemas[ref.replace('#/components/schemas/', '')] : schema;
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

/** Returns the list of violations; empty when `value` matches. */
function violations(value: unknown, schemaOrRef: Schema, path = '$'): string[] {
  const schema = resolve(schemaOrRef);
  const found: string[] = [];
  const actual = typeOf(value);
  if (schema.type && !(schema.type === actual || (schema.type === 'number' && actual === 'integer'))) {
    return [`${path}: expected ${schema.type}, got ${actual}`];
  }
  if (schema.enum && !schema.enum.includes(value)) found.push(`${path}: not one of ${schema.enum}`);
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) found.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) found.push(`${path}: longer than ${schema.maxLength}`);
    if (schema.format === 'uri' && !URL.canParse(value)) found.push(`${path}: not a URI`);
  }
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) found.push(`${path}: below ${schema.minimum}`);
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) found.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.items) value.forEach((item, i) => found.push(...violations(item, schema.items, `${path}[${i}]`)));
  }
  if (actual === 'object') {
    const object = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in object)) found.push(`${path}.${key}: required`);
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (key in object) found.push(...violations(object[key], sub as Schema, `${path}.${key}`));
    }
  }
  return found;
}

/** Checks `params` against a method's documented params, by position or by name. */
function paramViolations(method: string, params: unknown): string[] {
  const { paramStructure, params: documented } = spec.methods[method];
  if (paramStructure === 'by-name') {
    if (typeOf(params) !== 'object') return ['params: expected an object (by-name)'];
    const named = params as Record<string, unknown>;
    return documented.flatMap((p: Schema) =>
      p.name in named ? violations(named[p.name], p.schema, p.name) : p.required ? [`${p.name}: required`] : [],
    );
  }
  if (!Array.isArray(params)) return ['params: expected an array (by-position)'];
  if (params.length !== documented.length) return [`params: expected ${documented.length} item(s)`];
  return documented.flatMap((p: Schema, i: number) => violations(params[i], p.schema, p.name));
}

// ── The rules MetaMask enforces at run time (metamask-extension a08f9fa, core 8d0cee5) ──────────────────────────

/** app/scripts/lib/rpc-method-middleware/handlers/ethereum-chain-utils.ts: validateAddEthereumChainParams */
function metaMaskAddChainErrors([chain]: unknown[]): string[] {
  const errors: string[] = [];
  const { chainId, chainName, nativeCurrency, rpcUrls, ...other } = chain as Record<string, any>;
  const extra = Object.keys(other).filter((key) => !['iconUrls', 'blockExplorerUrls'].includes(key));
  if (extra.length > 0) errors.push(`unsupported keys ${extra}`);
  if (typeof chainId !== 'string' || !/^0x[1-9a-f][0-9a-f]*$/.test(chainId)) errors.push('chainId not 0x-prefixed lower-case unpadded hex');
  else if (parseInt(chainId, 16) > 4503599627370476) errors.push('chainId above the max safe chain id');
  const accepted = (u: string) => {
    const url = URL.parse(u);
    return url !== null && (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.protocol === 'https:');
  };
  if (!Array.isArray(rpcUrls) || !rpcUrls.some(accepted)) errors.push('no https or localhost rpc url');
  if (typeof chainName !== 'string' || chainName.length === 0 || chainName.length > 100) errors.push('chainName');
  if (nativeCurrency !== null) {
    if (nativeCurrency?.decimals !== 18) errors.push('nativeCurrency.decimals must be 18');
    // The code takes 1-6 characters; the spec's error text says 2-6.
    if (typeof nativeCurrency?.symbol !== 'string' || nativeCurrency.symbol.length < 2 || nativeCurrency.symbol.length > 6) {
      errors.push('nativeCurrency.symbol must be 2-6 characters');
    }
  }
  return errors;
}

/** packages/assets-controllers/src/TokensController.ts: watchAsset */
function metaMaskWatchAssetErrors(params: { type: string; options: Record<string, any> }): string[] {
  const errors: string[] = [];
  const { type, options } = params;
  if (type !== 'ERC20') errors.push(`type ${type}`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(options.address ?? '')) errors.push('address');
  if (typeof options.symbol !== 'string' || options.symbol.length > 11) errors.push('symbol');
  if (!Number.isInteger(options.decimals) || options.decimals < 0 || options.decimals > 36) errors.push('decimals');
  return errors;
}

function decodeString(result: string): string {
  const bytes = Buffer.from(result.slice(2), 'hex');
  const length = Number(BigInt(`0x${bytes.subarray(32, 64).toString('hex')}`));
  return bytes.subarray(64, 64 + length).toString('utf8');
}

// ── Tests ──────────────────────────────────────────────────────────────────────────────────────────────────────

describe('MetaMask parameters', () => {
  let mock: TestMock;
  let apiKey: string;

  before(async () => {
    mock = await startTestMock();
    apiKey = await issueApiKey(mock);
    await post(mock, '/registrations', [CFT_KIND, CFT_CONTRACT, CFT_VIEWING_KEY, apiKey, ALICE]);
    await post(mock, '/registrations', [PASSPORT_KIND, PASSPORT_CONTRACT, PASSPORT_VIEWING_KEY, apiKey, ALICE]);
    await post(mock, '/mock/amounts', CFT_AMOUNTS);
    await post(mock, '/mock/amounts', PASSPORT_AMOUNTS);
  });
  after(() => mock.close());

  it('the schema check is not vacuous: it rejects broken parameters', () => {
    assert.notDeepEqual(paramViolations('wallet_addEthereumChain', [{ chainId: '0x1', chainName: 'x', rpcUrls: [] }]), []);
    assert.notDeepEqual(paramViolations('wallet_addEthereumChain', [{ chainId: 1, chainName: 'x', nativeCurrency: { symbol: 'X', decimals: 18 }, rpcUrls: ['a'] }]), []);
    assert.notDeepEqual(paramViolations('wallet_watchAsset', { type: 'ERC20', options: { address: '0x1', symbol: 'TOOLONGSYMBOL' } }), []);
    assert.notDeepEqual(paramViolations('wallet_watchAsset', [{ type: 'ERC20' }]), []);
    assert.notDeepEqual(metaMaskAddChainErrors([{ chainId: '0x0554', chainName: 'x', nativeCurrency: { symbol: 'X', decimals: 6 }, rpcUrls: ['http://10.0.0.1/'], extra: 1 }]), []);
  });

  it('wallet_addEthereumChain: documented shape, MetaMask\'s rules, and the endpoint\'s own chain id', async () => {
    const url = rpcUrlFor(mock.url, apiKey);
    assert.equal(url, `${mock.url}/?api-key=${apiKey}`);
    const params = addEthereumChainParams(url);
    assert.deepEqual(paramViolations('wallet_addEthereumChain', params), []);
    assert.deepEqual(metaMaskAddChainErrors(params), []);
    // MetaMask compares the endpoint's eth_chainId with the requested chainId as strings.
    const answered = (await fetch(params[0].rpcUrls[0], {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId' }),
    }).then((r) => r.json())) as { result: string };
    assert.equal(answered.result, params[0].chainId);
  });

  it('wallet_switchEthereumChain: documented shape', () => {
    const params = switchEthereumChainParams();
    assert.deepEqual(paramViolations('wallet_switchEthereumChain', params), []);
    assert.equal(params[0].chainId, CHAIN_ID_HEX);
  });

  it('wallet_watchAsset for every listed token: documented shape, MetaMask\'s rules, and the contract\'s own symbol and decimals', async () => {
    const tokens = (await rpc(mock, apiKey, LIST_TOKENS_METHOD, [ALICE])).result;
    assert.equal(tokens.length, 3);
    for (const token of tokens) {
      const params = watchAssetParams(token);
      assert.deepEqual(paramViolations('wallet_watchAsset', params), [], token.symbol);
      assert.deepEqual(metaMaskWatchAssetErrors(params), [], token.symbol);
      // MetaMask refuses the request when these differ from what the contract answers.
      const symbol = (await rpc(mock, apiKey, 'eth_call', [{ to: token.address, data: '0x95d89b41' }, 'latest'])).result;
      const decimals = (await rpc(mock, apiKey, 'eth_call', [{ to: token.address, data: '0x313ce567' }, 'latest'])).result;
      assert.equal(decodeString(symbol).toUpperCase(), params.options.symbol.toUpperCase());
      assert.equal(Number(BigInt(decimals)), params.options.decimals);
    }
    const withImage = watchAssetParams({ ...tokens[0], image: 'https://example.invalid/token.svg' });
    assert.deepEqual(paramViolations('wallet_watchAsset', withImage), []);
    // Only documented option keys, and the name: MetaMask 13.60.0 shows a watched token's name only when it is given.
    assert.deepEqual(Object.keys(watchAssetParams(tokens[0]).options).sort(), ['address', 'decimals', 'name', 'symbol']);
    assert.equal(watchAssetParams(tokens[0]).options.name, tokens[0].name);
    assert.equal('name' in watchAssetParams({ ...tokens[0], name: '' }).options, false);
  });

  it('the builders refuse what MetaMask would refuse', () => {
    const token = { address: `0x${'ab'.repeat(20)}`, symbol: 'OK', decimals: 6 };
    assert.throws(() => watchAssetParams({ ...token, symbol: 'X' }));
    assert.throws(() => watchAssetParams({ ...token, symbol: 'TWELVECHARSX' }));
    assert.throws(() => watchAssetParams({ ...token, decimals: 37 }));
    assert.throws(() => watchAssetParams({ ...token, decimals: 1.5 }));
    assert.throws(() => watchAssetParams({ ...token, address: '0x1234' }));
    assert.throws(() => rpcUrlFor('http://192.168.100.82:8545', 'k'));
    assert.throws(() => rpcUrlFor('http://127.0.0.1:8545', ''));
    assert.throws(() => addEthereumChainParams('http://10.0.0.1:8545/?api-key=k'));
    assert.equal(rpcUrlFor('https://umbradb.example', 'k'), 'https://umbradb.example/?api-key=k');
  });
});
