// The Ethereum JSON-RPC that MetaMask reads: the reads it calls on a custom network, ERC-20 views of the private
// tokens, and one method that lists an API key's private tokens. Every sending or signing method is refused.

import { createHash } from 'node:crypto';
import { CHAIN_ID, CHAIN_ID_HEX, GENESIS_TIME_MS, LIST_TOKENS_METHOD, blockNumberAt } from './network.ts';
import type { Store } from './store.ts';
import { InputError, parseEvmAddress, type EvmAddress } from './values.ts';

export interface RpcContext {
  store: Store;
  apiKey: string;
  now: () => number;
  onMethod?: (method: string) => void;
}

type RpcId = string | number | null;
export type RpcResponse =
  | { jsonrpc: '2.0'; id: RpcId; result: unknown }
  | { jsonrpc: '2.0'; id: RpcId; error: { code: number; message: string; data?: unknown } };

/** EIP-1474 "Method not supported": the answer to every sending or signing method. */
export const REFUSED_CODE = -32004;
const REFUSED_PREFIXES = ['eth_send', 'eth_sign', 'personal_', 'eth_submit', 'wallet_send'];
const REFUSED_METHODS = new Set(['eth_estimateGas', 'eth_createAccessList']);

export function isRefusedMethod(method: string): boolean {
  return REFUSED_METHODS.has(method) || REFUSED_PREFIXES.some((prefix) => method.startsWith(prefix));
}

class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export function rpcErrorResponse(id: RpcId, code: number, message: string, data?: unknown): RpcResponse {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

/** Answers one request or a batch; undefined when every request was a notification. */
export function handleRpc(body: unknown, context: RpcContext): RpcResponse | RpcResponse[] | undefined {
  if (!Array.isArray(body)) {
    return handleOne(body, context);
  }
  if (body.length === 0) {
    return rpcErrorResponse(null, -32600, 'invalid request: empty batch');
  }
  const responses = body.map((request) => handleOne(request, context)).filter((r) => r !== undefined);
  return responses.length > 0 ? responses : undefined;
}

function handleOne(request: unknown, context: RpcContext): RpcResponse | undefined {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    return rpcErrorResponse(null, -32600, 'invalid request');
  }
  const { jsonrpc, method, params, id } = request as Record<string, unknown>;
  const isNotification = !('id' in request);
  if (!isNotification && id !== null && typeof id !== 'string' && typeof id !== 'number') {
    return rpcErrorResponse(null, -32600, 'invalid request: bad id');
  }
  const requestId = (id ?? null) as RpcId;
  if (jsonrpc !== '2.0' || typeof method !== 'string') {
    return rpcErrorResponse(requestId, -32600, 'invalid request');
  }
  context.onMethod?.(method);
  let response: RpcResponse;
  try {
    if (params !== undefined && !Array.isArray(params)) {
      throw new InputError('params must be an array');
    }
    response = { jsonrpc: '2.0', id: requestId, result: call(method, params ?? [], context) };
  } catch (error) {
    response =
      error instanceof RpcError ? rpcErrorResponse(requestId, error.code, error.message, error.data)
      : error instanceof InputError ? rpcErrorResponse(requestId, -32602, `invalid params: ${error.message}`)
      : rpcErrorResponse(requestId, -32603, 'internal error');
  }
  return isNotification ? undefined : response;
}

function call(method: string, params: unknown[], context: RpcContext): unknown {
  if (isRefusedMethod(method)) {
    throw new RpcError(
      REFUSED_CODE,
      `${method} is refused: this JSON-RPC (mock UmbraDB) only reads; it has no spend or signing methods`,
    );
  }
  switch (method) {
    case 'eth_chainId':
      return CHAIN_ID_HEX;
    case 'net_version':
      return String(CHAIN_ID);
    case 'eth_blockNumber':
      return quantity(BigInt(blockNumberAt(context.now())));
    case 'eth_getBlockByNumber': {
      const number = blockFromTag(params[0], blockNumberAt(context.now()));
      return number === null ? null : block(number);
    }
    case 'eth_getBalance':
    case 'eth_getTransactionCount':
      parseEvmAddress(params[0], 'address');
      return '0x0';
    case 'eth_gasPrice':
      return '0x0';
    case 'eth_getCode':
      return context.store.token(parseEvmAddress(params[0], 'address')) ? TOKEN_CODE : '0x';
    case 'eth_call':
      return ethCall(params[0], context);
    case LIST_TOKENS_METHOD: {
      const holder = params[0] === undefined ? undefined : parseEvmAddress(params[0]);
      return context.store.privateTokens(context.apiKey, holder);
    }
    default:
      throw new RpcError(-32601, `the method ${method} does not exist on this endpoint`);
  }
}

// ── eth_call: the ERC-20 views of a private token ────────────────────────────────────────────────────────────────

const SELECTOR = {
  name: '0x06fdde03',
  symbol: '0x95d89b41',
  decimals: '0x313ce567',
  balanceOf: '0x70a08231',
  supportsInterface: '0x01ffc9a7',
} as const;

/** Non-empty code for a token address: INVALID (0xfe), then a readable marker. */
const TOKEN_CODE = `0xfe${Buffer.from('mock-umbradb private token').toString('hex')}`;
const MAX_UINT256 = (1n << 256n) - 1n;

function revert(): RpcError {
  return new RpcError(3, 'execution reverted', '0x');
}

function ethCall(request: unknown, context: RpcContext): string {
  if (typeof request !== 'object' || request === null) {
    throw new InputError('eth_call takes a call object');
  }
  const { to, data, input } = request as Record<string, unknown>;
  const target = parseEvmAddress(to, 'to');
  const calldata = input ?? data ?? '0x';
  if (typeof calldata !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(calldata)) {
    throw new InputError('data must be 0x-prefixed hex bytes');
  }
  const token = context.store.token(target);
  if (!token) {
    return '0x'; // no code at this address, as a node answers
  }
  switch (calldata.slice(0, 10).toLowerCase()) {
    case SELECTOR.name:
      return encodeString(token.name);
    case SELECTOR.symbol:
      return encodeString(token.symbol);
    case SELECTOR.decimals:
      return `0x${word(BigInt(token.decimals))}`;
    case SELECTOR.balanceOf:
      return `0x${word(context.store.balanceOf(context.apiKey, token.address, addressArgument(calldata)))}`;
    case SELECTOR.supportsInterface:
      return `0x${word(0n)}`; // neither ERC-721 nor ERC-1155: MetaMask's checks before watching an ERC-20
    default:
      throw revert();
  }
}

function addressArgument(calldata: string): EvmAddress {
  const argument = calldata.slice(10, 74).toLowerCase();
  if (argument.length !== 64 || !argument.startsWith('0'.repeat(24))) {
    throw revert();
  }
  return `0x${argument.slice(24)}`;
}

function word(value: bigint): string {
  if (value < 0n || value > MAX_UINT256) {
    throw new RpcError(-32603, 'internal error: value out of uint256 range');
  }
  return value.toString(16).padStart(64, '0');
}

function encodeString(value: string): string {
  const bytes = Buffer.from(value, 'utf8');
  const paddedLength = Math.ceil(bytes.length / 32) * 64;
  return `0x${word(32n)}${word(BigInt(bytes.length))}${bytes.toString('hex').padEnd(paddedLength, '0')}`;
}

// ── Blocks: synthetic, one a second, empty ───────────────────────────────────────────────────────────────────────

const ZERO_32 = `0x${'00'.repeat(32)}`;
const EMPTY_TRIE_ROOT = '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421';
const EMPTY_UNCLES_HASH = '0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347';

function quantity(value: bigint): string {
  return `0x${value.toString(16)}`;
}

function blockFromTag(tag: unknown, latest: number): number | null {
  if (tag === 'latest' || tag === 'pending' || tag === 'safe' || tag === 'finalized') {
    return latest;
  }
  if (tag === 'earliest') {
    return 0;
  }
  if (typeof tag === 'string' && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(tag)) {
    const number = BigInt(tag);
    return number <= BigInt(latest) ? Number(number) : null;
  }
  throw new InputError('block must be a block tag or a hex quantity');
}

function blockHash(number: number): string {
  return `0x${createHash('sha256').update(`mock-umbradb:block:${number}`).digest('hex')}`;
}

/** No `baseFeePerGas`: MetaMask treats the network as legacy-fee and reads `eth_gasPrice`. */
function block(number: number) {
  return {
    number: quantity(BigInt(number)),
    hash: blockHash(number),
    parentHash: number === 0 ? ZERO_32 : blockHash(number - 1),
    nonce: '0x0000000000000000',
    mixHash: ZERO_32,
    sha3Uncles: EMPTY_UNCLES_HASH,
    logsBloom: `0x${'00'.repeat(256)}`,
    transactionsRoot: EMPTY_TRIE_ROOT,
    stateRoot: EMPTY_TRIE_ROOT,
    receiptsRoot: EMPTY_TRIE_ROOT,
    miner: `0x${'00'.repeat(20)}`,
    difficulty: '0x0',
    totalDifficulty: '0x0',
    extraData: '0x',
    size: '0x200',
    gasLimit: '0x1c9c380',
    gasUsed: '0x0',
    timestamp: quantity(BigInt(GENESIS_TIME_MS / 1000 + number)),
    transactions: [],
    uncles: [],
  };
}
