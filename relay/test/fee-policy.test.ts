// The relay's fee policy on the localnet: the fee each DUST spend declares, the node's refusal for a fee that is too
// short, and the fallback that balances the same proved input again with the multiplier doubled. Needs the localnet
// of test/localnet/ (see its README) and the compiled counter; skipped without them.
//
// - With the default policy, a counter deploy (midnight-js through the page's providers) and a call declare
//   max(20 DUST, 1.8 × estimate), read from the DUST spend the indexer holds, and are accepted. The accepted call
//   submitted again gets the same id and nothing new. A balanced call submitted after its TTL is refused for another
//   reason and answered at once, without a retry.
// - A relay whose only step declares half the estimate (floor 0, multiplier and cap 0.5) shows the node's refusal for
//   the fee, answered without a retry.
// - A relay that starts at half the estimate (floor 0, multiplier 0.5, cap 10) gets its first submissions refused for
//   the fee and balances again with the multiplier doubled until the node accepts; the caller (midnight-js through the
//   page's providers, the two-step routes, /relay) gets the accepted transaction's id and result.
//
// Below a multiplier of 1 the relay declares less than the estimate, which the wallet SDK can balance only while the
// user's part pays at least the difference on its own: a counter deploy does at 0.5, a counter call does not. The
// cases at 0.5 therefore use counter deploys.
//
// One relay at a time uses the genesis wallet: the suites run one file at a time, and each block below stops its relay
// before the next starts.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { GENESIS_SEED, localnet } from './helpers/env.ts';
import { checkDeclared, DEFAULT_FLOOR_SPECKS as FLOOR, declaredIn, erasedFee } from './helpers/fees.ts';
import { dust, includedTx } from './helpers/indexer.ts';
import { startRelay, workDir, type LogLine, type RelayProcess } from './helpers/relay-process.ts';

const env = localnet();
const skip = env === undefined ? 'no localnet: set AA00083_RUN_ENV or the TEST_* URLs' : false;

const TOKEN = `fee-test-${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
const FEE_MESSAGES = ['balanced', 'refused for its fee', 'balanced again for the fee', 'submitted', 'refused for its fee at every multiplier', 'refused'];

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

async function post(relay: RelayProcess, route: string, body: unknown) {
  const res = await fetch(`${relay.url}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> };
}

/** The relay's fee-policy log lines from line `from` on. */
function feeLines(relay: RelayProcess, from: number): LogLine[] {
  return relay.lines.slice(from).filter((l) => FEE_MESSAGES.includes(l.msg));
}

const results: Record<string, unknown> = { startedAt: new Date().toISOString() };

describe('the fee policy on the localnet', { skip }, () => {
  let run: string;
  let stateDir: string;
  let client: typeof import('./helpers/counter-client.ts');
  const relayOpts = { url: '', token: TOKEN };
  let counter = '';
  let acceptedFinal: string | undefined;

  const start = (name: string, settings: Record<string, string>) =>
    startRelay({ env: env!, stateDir, seed: GENESIS_SEED, extraEnv: { RELAY_TOKEN: TOKEN, ...settings }, logFile: path.join(run, `relay-${name}.log`) });

  before(async () => {
    client = await import('./helpers/counter-client.ts');
    run = workDir(env!.workDir, `fee-${new Date().toISOString().replace(/[:.]/g, '')}`);
    stateDir = path.join(run, 'state');
  });

  after(() => {
    if (run) writeFileSync(path.join(run, 'results.json'), JSON.stringify(results, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  });

  describe('the default policy: max(20 DUST, 1.8 × estimate)', () => {
    let relay: RelayProcess;
    before(async () => {
      relay = await start('default', {});
      relayOpts.url = relay.url;
    });
    after(async () => {
      if (relay) await relay.stop();
    });

    it('/status reports the policy and no fee retry', async () => {
      const s = await relay.status(TOKEN);
      assert.deepEqual(s.feePolicy, { floorDust: '20', floorSpecks: FLOOR.toString(), multiplier: 1.8, multiplierCap: 10, steps: [1.8, 3.6, 7.2, 10] });
      assert.deepEqual([s.relay.feeRefusals, s.relay.feeRetries, s.relay.acceptedAfterFeeRetry], [0, 0, 0]);
      assert.equal(s.feeMargin, undefined);
    });

    it('a counter deploy through midnight-js and the page providers declares max(20 DUST, 1.8 × estimate) and is accepted', async () => {
      const from = relay.lines.length;
      const a = await client.deployCounter(env!, relayOpts);
      assert.equal(a.status, 'SucceedEntirely');
      counter = a.address;
      const balanced = feeLines(relay, from).filter((l) => l.msg === 'balanced');
      assert.equal(balanced.length, 1);
      const b = balanced[0]!;
      assert.equal(b.feeMultiplier, 1.8);
      const estimate = BigInt(String(b.estimatedFeeSpecks));
      const declared = BigInt(String(b.declaredFeeSpecks));
      const excess = checkDeclared(declared, FLOOR, 1_800, estimate);
      const t = await includedTx(env!.indexerHttp, a.txId);
      assert.equal(t.status, 'SUCCESS');
      assert.equal(t.hash, b.txHash, 'the transaction balanced is the one included');
      assert.equal(declaredIn(t.raw), declared, 'the DUST spend on chain declares what the relay logged');
      assert.ok(t.feeSpecks <= declared, 'the fee paid by the ledger is at most the fee declared');
      const erased = erasedFee(t.raw, t.parametersBefore);
      // Recorded, not checked: the price can move between the estimate and the block before inclusion.
      const estimateOverErased = Number(estimate) / Number(erased);
      results.defaultDeploy = {
        txId: a.txId,
        txHash: t.hash,
        height: t.height,
        estimatedFeeDust: dust(estimate),
        declaredFeeDust: dust(declared),
        onChainDeclaredDust: dust(declaredIn(t.raw)),
        indexerFeeDust: dust(t.feeSpecks),
        erasedFeeDust: dust(erased),
        estimateOverErased,
        oneEightTimesEstimateDust: dust((estimate * 1_800n + 999n) / 1000n),
        floorApplies: declared - excess === FLOOR,
        excessSpecks: excess,
      };
    });

    it('a call through /balance declares the same way, and /submit answers that same transaction with no retry', async () => {
      assert.ok(counter, 'needs the deployed counter');
      const before = await client.counterValue(env!, counter);
      const inc = await client.provedIncrement(env!, relayOpts, counter);
      const b = await post(relay, '/balance', { tx: hex(inc.bytes) });
      assert.equal(b.status, 200, JSON.stringify(b.json));
      const estimate = BigInt(b.json.estimatedFeeSpecks);
      const declared = BigInt(b.json.declaredFeeSpecks);
      assert.equal(b.json.feeMultiplier, 1.8);
      checkDeclared(declared, FLOOR, 1_800, estimate);
      assert.equal(declaredIn(Buffer.from(b.json.tx, 'hex')), declared, 'the finalized DUST spend declares the answered fee');
      const s = await post(relay, '/submit', { tx: b.json.tx });
      assert.equal(s.status, 200, JSON.stringify(s.json));
      assert.equal(s.json.txHash, b.json.txHash);
      assert.equal(s.json.feeRetries, 0);
      assert.equal(s.json.feeAttempts, undefined);
      assert.equal(s.json.declaredFeeSpecks, b.json.declaredFeeSpecks);
      assert.equal(s.json.feeMultiplier, 1.8);
      const t = await includedTx(env!.indexerHttp, s.json.txId);
      assert.equal(t.status, 'SUCCESS');
      assert.equal(declaredIn(t.raw), declared);
      assert.equal(await client.counterValue(env!, counter), before + 1n);
      acceptedFinal = b.json.tx;
      results.defaultCall = {
        txId: s.json.txId,
        txHash: s.json.txHash,
        firstIdentifierIsTxId: b.json.identifiers[0] === s.json.txId,
        estimatedFeeDust: dust(estimate),
        declaredFeeDust: dust(declared),
        indexerFeeDust: dust(t.feeSpecks),
        erasedFeeDust: dust(erasedFee(t.raw, t.parametersBefore)),
        height: t.height,
      };
    });

    it('the accepted call submitted again gets the same id; nothing is balanced or retried', async () => {
      assert.ok(acceptedFinal, 'needs the accepted call');
      const before = (await relay.status(TOKEN)).relay;
      const from = relay.lines.length;
      const r = await post(relay, '/submit', { tx: acceptedFinal });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.txId, (results.defaultCall as { txId: string }).txId);
      assert.equal(r.json.feeRetries, 0);
      const messages = feeLines(relay, from).map((l) => l.msg);
      assert.deepEqual(messages, ['submitted']);
      const after = (await relay.status(TOKEN)).relay;
      assert.deepEqual([after.feeRefusals, after.feeRetries], [before.feeRefusals, before.feeRetries]);
      results.submittedAgain = { status: r.status, answer: r.json, logMessages: messages };
    });

    it("another refusal (a balanced call submitted after its TTL) is answered at once with the node's code, no retry", async () => {
      assert.ok(counter, 'needs the deployed counter');
      const inc = await client.provedIncrement(env!, relayOpts, counter);
      const b = await post(relay, '/balance', { tx: hex(inc.bytes), ttl: new Date(Date.now() + 20_000).toISOString() });
      assert.equal(b.status, 200, JSON.stringify(b.json));
      await delay(Math.max(0, new Date(b.json.ttl).getTime() - Date.now()) + 15_000);
      const before = (await relay.status(TOKEN)).relay;
      const from = relay.lines.length;
      const r = await post(relay, '/submit', { tx: b.json.tx });
      assert.equal(r.status, 502, JSON.stringify(r.json));
      const node = r.json.node as { code?: unknown; message?: unknown; data?: unknown };
      assert.ok(node && typeof node.code === 'number', `the answer carries the node's refusal: ${JSON.stringify(r.json)}`);
      assert.ok(!/Custom error: 138(?!\d)/.test(`${String(node.data)} ${String(node.message)}`), 'not the refusal for the fee');
      assert.equal(r.json.feeAttempts, undefined);
      const messages = feeLines(relay, from).map((l) => l.msg);
      assert.ok(!messages.includes('refused for its fee'), messages.join(', '));
      assert.ok(!messages.includes('balanced again for the fee'), messages.join(', '));
      assert.equal(messages.filter((m) => m === 'balanced').length, 0, 'nothing balanced');
      const after = (await relay.status(TOKEN)).relay;
      assert.deepEqual([after.feeRefusals, after.feeRetries], [before.feeRefusals, before.feeRetries]);
      results.otherRefusal = { ttl: b.json.ttl, status: r.status, answer: r.json, logMessages: messages };
    });
  });

  describe('a fee-short submission with no step left (floor 0, multiplier and cap 0.5)', () => {
    let relay: RelayProcess;
    before(async () => {
      relay = await start('short', { RELAY_FEE_FLOOR_DUST: '0', RELAY_FEE_MULTIPLIER: '0.5', RELAY_FEE_MULTIPLIER_CAP: '0.5' });
      relayOpts.url = relay.url;
    });
    after(async () => {
      if (relay) await relay.stop();
    });

    it("the node refuses it for its fee (JSON-RPC 1010, custom error 138); the relay answers 502 without a retry", async () => {
      assert.deepEqual((await relay.status(TOKEN)).feePolicy.steps, [0.5]);
      const deploy = await client.provedDeploy(env!, relayOpts);
      const from = relay.lines.length;
      const r = await post(relay, '/relay', { tx: hex(deploy.bytes) });
      assert.equal(r.status, 502, JSON.stringify(r.json));
      assert.equal(r.json.node?.code, 1010, JSON.stringify(r.json));
      assert.equal(r.json.node?.data, `Custom error: 138`, JSON.stringify(r.json));
      assert.match(r.json.error, /^the node refused the transaction: 1010: /);
      assert.equal(r.json.feeAttempts?.length, 1);
      const lines = feeLines(relay, from);
      const balanced = lines.find((l) => l.msg === 'balanced')!;
      const estimate = BigInt(String(balanced.estimatedFeeSpecks));
      checkDeclared(BigInt(String(balanced.declaredFeeSpecks)), 0n, 500, estimate);
      assert.equal(r.json.feeAttempts[0].declaredFeeSpecks, String(balanced.declaredFeeSpecks));
      assert.equal(r.json.feeAttempts[0].feeMultiplier, 0.5);
      const refused = lines.filter((l) => l.msg === 'refused for its fee');
      assert.equal(refused.length, 1);
      assert.equal(refused[0]!.retriesLeft, 0);
      assert.equal(lines.filter((l) => l.msg === 'balanced again for the fee').length, 0);
      const s = (await relay.status(TOKEN)).relay;
      assert.deepEqual([s.feeRefusals, s.feeRetries, s.acceptedAfterFeeRetry], [1, 0, 0]);
      results.feeShort = { answer: r.json, balanced, refused: refused[0], estimatedFeeDust: dust(estimate) };
    });

    it("a counter call, whose own part pays less than half its estimate, cannot be balanced at 0.5: 422, nothing submitted", async () => {
      assert.ok(counter, 'needs the deployed counter');
      const before = (await relay.status(TOKEN)).relay;
      const inc = await client.provedIncrement(env!, relayOpts, counter);
      const r = await post(relay, '/relay', { tx: hex(inc.bytes) });
      assert.equal(r.status, 422, JSON.stringify(r.json));
      assert.match(r.json.error, /^the fee to declare at multiplier 0\.5 is below what this transaction's own part pays: /);
      const after = (await relay.status(TOKEN)).relay;
      assert.deepEqual([after.balanced, after.submitted, after.feeRefusals], [before.balanced, before.submitted, before.feeRefusals]);
      results.callBelowOne = { status: r.status, answer: r.json };
    });
  });

  describe('the fallback (floor 0, multiplier from 0.5): balanced again with the multiplier doubled until accepted', () => {
    let relay: RelayProcess;
    before(async () => {
      relay = await start('fallback', { RELAY_FEE_FLOOR_DUST: '0', RELAY_FEE_MULTIPLIER: '0.5' });
      relayOpts.url = relay.url;
    });
    after(async () => {
      if (relay) await relay.stop();
    });

    /** Checks one fallback in the log: refusals for the fee at 0.5, 1, …, each followed by a balance at twice the
     *  multiplier that declares ⌈m × estimate⌉ (see checkDeclared), and the accepted transaction last. */
    function checkSteps(lines: LogLine[], acceptedHash: string) {
      const refused = lines.filter((l) => l.msg === 'refused for its fee');
      const again = lines.filter((l) => l.msg === 'balanced again for the fee');
      assert.ok(refused.length >= 1, 'at least one refusal for the fee');
      assert.equal(again.length, refused.length, 'one new balance after each refusal');
      const multipliers = [0.5, 1, 2, 4];
      refused.forEach((l, i) => assert.equal(l.feeMultiplier, multipliers[i]));
      again.forEach((l, i) => {
        assert.equal(l.feeMultiplier, multipliers[i + 1]);
        checkDeclared(BigInt(String(l.declaredFeeSpecks)), 0n, multipliers[i + 1]! * 1000, BigInt(String(l.estimatedFeeSpecks)));
      });
      assert.equal(again.at(-1)!.txHash, acceptedHash);
      const submitted = lines.filter((l) => l.msg === 'submitted');
      assert.equal(submitted.length, 1);
      assert.equal(submitted[0]!.feeRetries, again.length);
      assert.equal(submitted[0]!.txHash, acceptedHash);
      return { refused, again, submitted: submitted[0]! };
    }

    it('/status reports the steps 0.5, 1, 2, 4', async () => {
      assert.deepEqual((await relay.status(TOKEN)).feePolicy.steps, [0.5, 1, 2, 4]);
    });

    it('a counter deploy through midnight-js and the page providers: refused for its fee, balanced again, accepted; midnight-js follows the accepted id', async () => {
      const from = relay.lines.length;
      const a = await client.deployCounter(env!, relayOpts);
      assert.equal(a.status, 'SucceedEntirely');
      assert.deepEqual(a.submitted, [a.txId], 'the provider got one id, and midnight-js waited for it');
      const t = await includedTx(env!.indexerHttp, a.txId);
      assert.equal(t.status, 'SUCCESS');
      const lines = feeLines(relay, from);
      const steps = checkSteps(lines, t.hash);
      const declared = BigInt(String(steps.again.at(-1)!.declaredFeeSpecks));
      assert.equal(declaredIn(t.raw), declared, 'the accepted DUST spend declares the last step');
      assert.ok(t.feeSpecks <= declared);
      for (const r of steps.refused) assert.ok(BigInt(String(r.declaredFeeSpecks)) < declared);
      results.fallbackDeploy = {
        txId: a.txId,
        acceptedTxHash: t.hash,
        indexerFeeDust: dust(t.feeSpecks),
        steps: lines.map((l) => ({ msg: l.msg, txHash: l.txHash, feeMultiplier: l.feeMultiplier, estimatedFeeSpecks: l.estimatedFeeSpecks, declaredFeeSpecks: l.declaredFeeSpecks, node: l.node, retriesLeft: l.retriesLeft, feeRetries: l.feeRetries })),
      };
    });

    it('/balance then /submit: the answer names the accepted transaction and the refused ones', async () => {
      const deploy = await client.provedDeploy(env!, relayOpts);
      const b = await post(relay, '/balance', { tx: hex(deploy.bytes) });
      assert.equal(b.status, 200, JSON.stringify(b.json));
      assert.equal(b.json.feeMultiplier, 0.5);
      checkDeclared(BigInt(b.json.declaredFeeSpecks), 0n, 500, BigInt(b.json.estimatedFeeSpecks));
      const from = relay.lines.length;
      const s = await post(relay, '/submit', { tx: b.json.tx });
      assert.equal(s.status, 200, JSON.stringify(s.json));
      assert.notEqual(s.json.txHash, b.json.txHash, 'another transaction was accepted');
      assert.ok(s.json.feeRetries >= 1);
      assert.equal(s.json.feeAttempts.length, s.json.feeRetries);
      assert.equal(s.json.feeAttempts[0].txHash, b.json.txHash);
      assert.equal(s.json.feeAttempts[0].node.code, 1010);
      assert.equal(s.json.feeAttempts[0].node.data, 'Custom error: 138');
      assert.equal(s.json.feeMultiplier, [1, 2, 4][s.json.feeRetries - 1]);
      const t = await includedTx(env!.indexerHttp, s.json.txId);
      assert.equal(t.status, 'SUCCESS');
      assert.equal(t.hash, s.json.txHash);
      assert.equal(declaredIn(t.raw), BigInt(s.json.declaredFeeSpecks));
      checkSteps(feeLines(relay, from), s.json.txHash);
      assert.equal(await client.counterValue(env!, deploy.address), 0n, 'the counter is deployed');
      results.fallbackTwoStep = {
        balanced: { txHash: b.json.txHash, identifiers: b.json.identifiers, estimatedFeeSpecks: b.json.estimatedFeeSpecks, declaredFeeSpecks: b.json.declaredFeeSpecks },
        answer: s.json,
        sameFirstIdentifier: b.json.identifiers[0] === s.json.txId,
        indexerFeeDust: dust(t.feeSpecks),
        height: t.height,
      };
    });

    it('/relay: the same in one request', async () => {
      const deploy = await client.provedDeploy(env!, relayOpts);
      const from = relay.lines.length;
      const r = await post(relay, '/relay', { tx: hex(deploy.bytes) });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.ok(r.json.feeRetries >= 1);
      const t = await includedTx(env!.indexerHttp, r.json.txId);
      assert.equal(t.status, 'SUCCESS');
      assert.equal(t.hash, r.json.txHash);
      assert.equal(declaredIn(t.raw), BigInt(r.json.declaredFeeSpecks));
      checkSteps(feeLines(relay, from), r.json.txHash);
      assert.equal(await client.counterValue(env!, deploy.address), 0n, 'the counter is deployed');
      results.fallbackRelay = { answer: r.json, indexerFeeDust: dust(t.feeSpecks) };
    });

    it('/status counts the refusals for the fee, the retries and the transactions accepted after one', async () => {
      const s = await relay.status(TOKEN);
      assert.ok(s.relay.feeRefusals >= 3);
      assert.equal(s.relay.feeRetries, s.relay.feeRefusals);
      assert.equal(s.relay.acceptedAfterFeeRetry, 3);
      assert.equal(s.relay.submitted, 3);
      assert.equal(s.pendingTransactions, 0);
      results.fallbackStatus = s.relay;
    });
  });
});
