// The page's relay client: a "not synced" refusal is sent again after the relay's Retry-After, any other refusal is
// not, and the retries stop after the client's limit.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RelayRequestError, relayClient } from '../../src/relay-provider.ts';

type Answer = { status: number; body: unknown; retryAfter?: string };

/** A `fetch` that gives `answers` in order (the last one again when they run out) and counts the calls. */
function scripted(answers: Answer[]) {
  const calls: string[] = [];
  const fetch = (async (url: string) => {
    calls.push(new URL(url).pathname);
    const a = answers[Math.min(calls.length - 1, answers.length - 1)]!;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (a.retryAfter !== undefined) headers['retry-after'] = a.retryAfter;
    return new Response(JSON.stringify(a.body), { status: a.status, headers });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const NOT_SYNCED: Answer = { status: 503, body: { error: 'the relay wallet is not synced yet' }, retryAfter: '1' };

test('a "not synced" refusal is sent again after the Retry-After, and the answer comes through', async () => {
  const { fetch, calls } = scripted([NOT_SYNCED, { status: 200, body: { txId: 'ab'.repeat(32) } }]);
  const started = Date.now();
  const txId = await relayClient({ url: 'http://127.0.0.1:1', fetch }).submit(new Uint8Array([1, 2, 3]));
  assert.equal(txId, 'ab'.repeat(32));
  assert.deepEqual(calls, ['/submit', '/submit']);
  assert.ok(Date.now() - started >= 1000, 'waited the Retry-After');
});

test('any other refusal is not sent again', async () => {
  const { fetch, calls } = scripted([{ status: 503, body: { error: 'the relay wallet has not enough DUST for the fee' }, retryAfter: '1' }]);
  await assert.rejects(relayClient({ url: 'http://127.0.0.1:1', fetch }).submit(new Uint8Array([1])), (e: unknown) => e instanceof RelayRequestError && e.status === 503);
  assert.deepEqual(calls, ['/submit']);
});

test('the retries stop at the client limit with the relay\'s refusal', async () => {
  const { fetch, calls } = scripted([NOT_SYNCED]);
  await assert.rejects(
    relayClient({ url: 'http://127.0.0.1:1', fetch, notSyncedWaitMs: 1500 }).submit(new Uint8Array([1])),
    (e: unknown) => e instanceof RelayRequestError && /not synced/.test(e.message),
  );
  assert.deepEqual(calls, ['/submit', '/submit']);
});
