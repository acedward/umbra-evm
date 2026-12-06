import assert from 'node:assert/strict';
import { startMock, type RunningMock } from '../src/http.ts';

export interface TestMock extends RunningMock {
  logs: string[];
  /** Moves the mock's clock, and so its block number. */
  advance: (ms: number) => void;
}

/** A mock on 127.0.0.1 at a port the system chooses (its ephemeral range starts above 10000). */
export async function startTestMock(): Promise<TestMock> {
  const logs: string[] = [];
  let clock = Date.UTC(2026, 11, 6, 12, 0, 0);
  const mock = await startMock({
    host: '127.0.0.1',
    port: 0,
    corsOrigin: '*',
    log: (line) => logs.push(line),
    now: () => clock,
  });
  assert.ok(mock.port >= 10000, `test port ${mock.port} must be 10000 or above`);
  return { ...mock, logs, advance: (ms) => (clock += ms) };
}

export async function post(mock: RunningMock, path: string, body?: unknown): Promise<{ status: number; headers: Headers; json: any }> {
  const response = await fetch(`${mock.url}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, json: text ? JSON.parse(text) : undefined };
}

export async function issueApiKey(mock: RunningMock): Promise<string> {
  const { status, json } = await post(mock, '/api-keys');
  assert.equal(status, 201);
  return json.apiKey;
}

/** One JSON-RPC call; returns the whole response object. */
export async function rpc(mock: RunningMock, apiKey: string, method: string, params?: unknown[]): Promise<any> {
  const { status, json } = await post(mock, `/?api-key=${apiKey}`, { jsonrpc: '2.0', id: 1, method, params });
  assert.equal(status, 200);
  return json;
}

export function rpcUrl(mock: RunningMock, apiKey: string): string {
  return `${mock.url}/?api-key=${apiKey}`;
}

/** ABI calldata for balanceOf(holder). */
export function balanceOfData(holder: string): string {
  return `0x70a08231${holder.slice(2).toLowerCase().padStart(64, '0')}`;
}

export function hex32(byte: string): string {
  return byte.repeat(32);
}

// Fixed values for story 4: one CFT account and one Passport account of the same MetaMask address.
// The kinds name the pinned builds: cft-client at 1e801e1 and Passport pull request 188 at c20d05d (spec decision 10).
export const CFT_KIND = 'cft-1e801e1';
export const PASSPORT_KIND = 'passport-c20d05d';
export const ALICE = '0xa11ce00000000000000000000000000000000001';
export const BOB = '0xb0b0000000000000000000000000000000000002';
export const CFT_CONTRACT = hex32('c1');
export const CFT_VIEWING_KEY = hex32('5a');
export const PASSPORT_CONTRACT = hex32('9a');
export const PASSPORT_VIEWING_KEY = hex32('6b');
export const TOKEN_TYPE_A = hex32('0a');
export const TOKEN_TYPE_B = hex32('0b');

export const CFT_AMOUNTS = {
  kind: CFT_KIND,
  contractAddress: CFT_CONTRACT,
  viewingKey: CFT_VIEWING_KEY,
  tokens: [{ amount: '97500', name: 'Story Token', symbol: 'STORY', decimals: 2 }],
};

export const PASSPORT_AMOUNTS = {
  kind: PASSPORT_KIND,
  contractAddress: PASSPORT_CONTRACT,
  viewingKey: PASSPORT_VIEWING_KEY,
  tokens: [
    { tokenType: TOKEN_TYPE_A, amount: '3', name: 'Shielded A', symbol: 'SHA', decimals: 0 },
    { tokenType: TOKEN_TYPE_B, amount: '1000000', name: 'Shielded B', symbol: 'SHB', decimals: 6 },
  ],
};
