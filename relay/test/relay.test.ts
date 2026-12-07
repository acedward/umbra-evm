// The relay on a localnet: user story 5's four scenarios, the status and log rules, CORS, the state on disk, the node's
// refusal in the answer, and a small Compact 0.36.1 contract deployed and called through the relay. Needs the localnet
// of test/localnet/ (see its README) and the compiled counter; skipped without them.
//
// Only one relay may use the genesis wallet at a time: the suites run one file at a time (--test-concurrency=1).

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { HDWallet, Roles } from '@midnightntwrk/wallet-sdk-hd';
import { generateMnemonic } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english.js';

import { GENESIS_SEED, localnet } from './helpers/env.ts';
import { dust, waitForTx } from './helpers/indexer.ts';
import { startRelay, workDir, type RelayProcess } from './helpers/relay-process.ts';

const env = localnet();
const skip = env === undefined ? 'no localnet: set AA00083_RUN_ENV or the TEST_* URLs' : false;

const ORIGIN = 'http://localhost:47001';
const OTHER_ORIGIN = 'http://localhost:47002';
const TOKEN = `relay-test-${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')}`;

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** The key material a log line or the state file must never carry: the seed and the three role seeds. */
function keyNeedles(seedHex: string): string[] {
  const seed = Buffer.from(seedHex, 'hex');
  const hd = HDWallet.fromSeed(seed);
  if (hd.type !== 'seedOk') throw new Error('seed');
  const r = hd.hdWallet.selectAccount(0).selectRoles([Roles.Zswap, Roles.NightExternal, Roles.Dust]).deriveKeysAt(0);
  if (r.type !== 'keysDerived') throw new Error('derive');
  const out: string[] = [];
  for (const b of [seed, r.keys[Roles.Zswap], r.keys[Roles.NightExternal], r.keys[Roles.Dust]]) {
    const h = hex(b);
    out.push(h, h.toUpperCase(), Buffer.from(b).toString('base64'));
  }
  return out.filter((n) => n.replace(/0/g, '').length > 4); // the genesis seed itself is mostly zeros; its role seeds are not
}

async function post(relay: RelayProcess, route: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${relay.url}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, json: (await res.json().catch(() => ({}))) as Record<string, any> };
}

const results: Record<string, unknown> = { startedAt: new Date().toISOString() };

describe('the relay on the localnet', { skip }, () => {
  let relay: RelayProcess;
  let run: string;
  let stateDir: string;
  let client: typeof import('./helpers/counter-client.ts');
  const relayOpts = { url: '', token: TOKEN };
  let counterA = '';
  let counterB = '';

  before(async () => {
    client = await import('./helpers/counter-client.ts');
    run = workDir(env!.workDir, `relay-${new Date().toISOString().replace(/[:.]/g, '')}`);
    stateDir = path.join(run, 'state');
    const t0 = Date.now();
    relay = await startRelay({
      env: env!,
      stateDir,
      seed: GENESIS_SEED,
      extraEnv: { RELAY_TOKEN: TOKEN, RELAY_CORS_ORIGINS: ORIGIN },
      logFile: path.join(run, 'relay.log'),
    });
    results.firstSyncMs = Date.now() - t0;
    relayOpts.url = relay.url;
  });

  after(async () => {
    if (relay) results.exitCode = await relay.stop();
    if (run) writeFileSync(path.join(run, 'results.json'), JSON.stringify(results, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  });

  it('/status: addresses, NIGHT, DUST and shielded balances, sync state and the indexer count; no key', async () => {
    const s = await relay.status(TOKEN);
    assert.equal(s.synced, true);
    assert.match(s.addresses.shielded, /^mn_shield-addr_undeployed1/);
    assert.match(s.addresses.unshielded, /^mn_addr_undeployed1/);
    assert.match(s.addresses.dust, /^mn_dust_undeployed1/);
    assert.ok(BigInt(s.balances.night) > 0n);
    assert.ok(BigInt(s.balances.dustSpecks) > 0n);
    assert.ok(Object.keys(s.balances.shielded).length >= 1);
    assert.ok(s.indexerRequests.httpRequests + s.indexerRequests.wsMessagesSent > 0, 'the indexer requests are counted');
    const text = JSON.stringify(s);
    for (const n of keyNeedles(GENESIS_SEED)) assert.ok(!text.includes(n), 'no key material in /status');
    results.status = s;
  });

  it('scenario 4: with a token configured, a request without it or with a wrong one gets 401', async () => {
    const none = await fetch(`${relay.url}/status`);
    assert.equal(none.status, 401);
    assert.equal(none.headers.get('www-authenticate'), 'Bearer');
    const wrong = await fetch(`${relay.url}/status`, { headers: { authorization: 'Bearer wrong-token-0123456789' } });
    assert.equal(wrong.status, 401);
    const before = (await relay.status(TOKEN)).relay.balanced;
    const auths: Record<string, string>[] = [{}, { authorization: 'Bearer wrong-token-0123456789' }, { authorization: TOKEN }];
    for (const auth of auths) {
      const r = await fetch(`${relay.url}/relay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...auth },
        body: JSON.stringify({ tx: '00' }),
      });
      assert.equal(r.status, 401);
    }
    assert.equal((await relay.status(TOKEN)).relay.balanced, before);
    const ok = await fetch(`${relay.url}/status`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(ok.status, 200);
  });

  it('CORS: the configured origin passes; another origin is refused; a non-JSON POST is refused', async () => {
    const pre = await fetch(`${relay.url}/relay`, {
      method: 'OPTIONS',
      headers: { origin: ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' },
    });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
    assert.match(pre.headers.get('access-control-allow-headers') ?? '', /authorization/);
    assert.match(pre.headers.get('access-control-allow-headers') ?? '', /content-type/);
    const get = await fetch(`${relay.url}/status`, { headers: { origin: ORIGIN, authorization: `Bearer ${TOKEN}` } });
    assert.equal(get.status, 200);
    assert.equal(get.headers.get('access-control-allow-origin'), ORIGIN);

    const otherPre = await fetch(`${relay.url}/relay`, {
      method: 'OPTIONS',
      headers: { origin: OTHER_ORIGIN, 'access-control-request-method': 'POST' },
    });
    assert.equal(otherPre.status, 403);
    assert.equal(otherPre.headers.get('access-control-allow-origin'), null);
    const otherGet = await fetch(`${relay.url}/status`, { headers: { origin: OTHER_ORIGIN, authorization: `Bearer ${TOKEN}` } });
    assert.equal(otherGet.status, 403);
    assert.equal(otherGet.headers.get('access-control-allow-origin'), null);
    // A "simple" cross-site POST (text/plain, no preflight) never reaches the wallet.
    const simple = await post(relay, '/relay', JSON.stringify({ tx: '00' }), { 'content-type': 'text/plain', origin: OTHER_ORIGIN });
    assert.equal(simple.status, 403);
    const textPlain = await post(relay, '/relay', JSON.stringify({ tx: '00' }), { 'content-type': 'text/plain' });
    assert.equal(textPlain.status, 415);
    results.cors = { preflight: pre.status, otherOriginPreflight: otherPre.status, otherOriginGet: otherGet.status };
  });

  it('a Compact 0.36.1 contract deployed through the two-step path (/balance, /submit)', async () => {
    const a = await client.deployCounter(env!, relayOpts);
    assert.equal(a.status, 'SucceedEntirely');
    const ta = await waitForTx(env!.indexerHttp, { identifier: a.txId });
    assert.equal(ta.status, 'SUCCESS');
    const b = await client.deployCounter(env!, relayOpts);
    const tb = await waitForTx(env!.indexerHttp, { identifier: b.txId });
    assert.equal(tb.status, 'SUCCESS');
    counterA = a.address;
    counterB = b.address;
    results.deploy = [
      { address: a.address, txId: a.txId, ms: a.ms, feeDust: dust(ta.feeSpecks), height: ta.height },
      { address: b.address, txId: b.txId, ms: b.ms, feeDust: dust(tb.feeSpecks), height: tb.height },
    ];
  });

  it('scenario 1: a proved, unbalanced call posted to /relay returns an id the indexer reports as accepted', async () => {
    assert.ok(counterA, 'needs the deployed counter');
    const before = await client.counterValue(env!, counterA);
    const inc = await client.provedIncrement(env!, relayOpts, counterA);
    const t0 = Date.now();
    const r = await post(relay, '/relay', { tx: hex(inc.bytes) });
    const callMs = Date.now() - t0;
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const ttlLeftMs = new Date(r.json.ttl).getTime() - (t0 + callMs);
    const t = await waitForTx(env!.indexerHttp, { identifier: r.json.txId });
    assert.equal(t.status, 'SUCCESS');
    assert.equal(await client.counterValue(env!, counterA), before + 1n);
    results.scenario1 = {
      txId: r.json.txId,
      proveMs: inc.proveMs,
      relayCallMs: callMs,
      balanceMs: r.json.balanceMs,
      ttl: r.json.ttl,
      ttlLeftAtAnswerMs: ttlLeftMs,
      feeDust: dust(t.feeSpecks),
      estimatedFeeDust: dust(BigInt(r.json.estimatedFeeSpecks)),
      height: t.height,
    };
  });

  it("a transaction the node refuses gets 502 with the node's code and message", async () => {
    assert.ok(counterA, 'needs the deployed counter');
    // A finalized call posted to /submit after its TTL has passed: the node refuses an expired intent.
    const inc = await client.provedIncrement(env!, relayOpts, counterA);
    const balanced = await post(relay, '/balance', { tx: hex(inc.bytes), ttl: new Date(Date.now() + 20_000).toISOString() });
    assert.equal(balanced.status, 200, JSON.stringify(balanced.json));
    const ttl = new Date(balanced.json.ttl).getTime();
    await delay(Math.max(0, ttl - Date.now()) + 15_000);
    const submittedAt = new Date().toISOString();
    const feeBefore = (await relay.status(TOKEN)).relay;
    const from = relay.lines.length;
    const r = await post(relay, '/submit', { tx: balanced.json.tx });
    assert.equal(r.status, 502, JSON.stringify(r.json));
    const node = r.json.node as { code?: unknown; message?: unknown; data?: unknown };
    assert.ok(node && typeof node === 'object', `the answer carries the node's refusal: ${JSON.stringify(r.json)}`);
    assert.equal(typeof node.code, 'number');
    assert.equal(typeof node.message, 'string');
    assert.match(r.json.error, /^the node refused the transaction: /);
    assert.ok(String(r.json.error).includes(String(node.code)), r.json.error);
    // Not a refusal for the fee: answered at once, nothing balanced again.
    assert.equal(r.json.feeAttempts, undefined);
    const after = relay.lines.slice(from).map((l) => l.msg);
    assert.ok(!after.includes('refused for its fee') && !after.includes('balanced again for the fee'), after.join(', '));
    const feeAfter = (await relay.status(TOKEN)).relay;
    assert.deepEqual([feeAfter.feeRefusals, feeAfter.feeRetries], [feeBefore.feeRefusals, feeBefore.feeRetries]);
    // The relay is idle again: the refused transaction's DUST was booked only until its TTL.
    let idle = await relay.status(TOKEN);
    for (const deadline = Date.now() + 60_000; (idle.pendingTransactions !== 0 || idle.coins.dustPending !== 0) && Date.now() < deadline; ) {
      await delay(1_000);
      idle = await relay.status(TOKEN);
    }
    assert.equal(idle.pendingTransactions, 0);
    assert.equal(idle.coins.dustPending, 0);
    results.nodeRefusal = { ttl: balanced.json.ttl, submittedAt, status: r.status, answer: r.json };
  });

  it('scenario 2: random bytes and an unproven transaction get 400, and nothing is spent', async () => {
    const before = await relay.status(TOKEN);
    const random = globalThis.crypto.getRandomValues(new Uint8Array(512));
    const unproven = await client.unprovenDeployBytes(env!, relayOpts);
    const answers: Record<string, number> = {};
    for (const [name, bytes] of [['random', random], ['unproven', unproven]] as const) {
      for (const route of ['/relay', '/balance', '/submit']) {
        const r = await post(relay, route, { tx: hex(bytes) });
        assert.equal(r.status, 400, `${name} on ${route}: ${JSON.stringify(r.json)}`);
        assert.match(r.json.error, /not a (proved, unbound|finalized)/);
        answers[`${name} ${route}`] = r.status;
      }
    }
    for (const body of ['not json', JSON.stringify({ tx: 'xyz' }), JSON.stringify({ tx: '0' }), JSON.stringify({})]) {
      const r = await post(relay, '/relay', body);
      assert.equal(r.status, 400);
    }
    const after = await relay.status(TOKEN);
    assert.equal(after.relay.balanced, before.relay.balanced);
    assert.equal(after.relay.submitted, before.relay.submitted);
    assert.equal(after.coins.dustPending, 0);
    assert.equal(after.coins.dustAvailable, before.coins.dustAvailable);
    assert.equal(after.pendingTransactions, before.pendingTransactions);
    assert.equal(after.balances.night, before.balances.night);
    assert.deepEqual(after.balances.shielded, before.balances.shielded);
    results.scenario2 = { answers, unprovenBytes: unproven.length };
  });

  it('scenario 3: two transactions posted at the same moment are balanced one after the other; both are accepted', async () => {
    assert.ok(counterA && counterB, 'needs both counters');
    const [ia, ib] = [
      await client.provedIncrement(env!, relayOpts, counterA),
      await client.provedIncrement(env!, relayOpts, counterB),
    ];
    const firstLine = relay.lines.length;
    const t0 = Date.now();
    const [ra, rb] = await Promise.all([post(relay, '/relay', { tx: hex(ia.bytes) }), post(relay, '/relay', { tx: hex(ib.bytes) })]);
    const wallMs = Date.now() - t0;
    assert.equal(ra.status, 200, JSON.stringify(ra.json));
    assert.equal(rb.status, 200, JSON.stringify(rb.json));
    const [ta, tb] = [await waitForTx(env!.indexerHttp, { identifier: ra.json.txId }), await waitForTx(env!.indexerHttp, { identifier: rb.json.txId })];
    assert.equal(ta.status, 'SUCCESS');
    assert.equal(tb.status, 'SUCCESS');
    // The log: one request's start comes after the other's submission, and the second waited in the queue.
    const lines = relay.lines.slice(firstLine).filter((l) => ['start', 'balanced', 'submitted'].includes(l.msg));
    const order = lines.map((l) => `${l.msg}:${l.rid}`);
    const rids = [...new Set(lines.map((l) => String(l.rid)))];
    assert.equal(rids.length, 2, order.join(' '));
    const [first, second] = rids as [string, string];
    assert.deepEqual(order, [`start:${first}`, `balanced:${first}`, `submitted:${first}`, `start:${second}`, `balanced:${second}`, `submitted:${second}`]);
    const secondStart = lines.find((l) => l.msg === 'start' && l.rid === second)!;
    assert.ok(Number(secondStart.queuedMs) > 1000, `the second request waited in the queue (${secondStart.queuedMs} ms)`);
    results.scenario3 = {
      wallMs,
      order,
      secondQueuedMs: secondStart.queuedMs,
      fees: [dust(ta.feeSpecks), dust(tb.feeSpecks)],
      heights: [ta.height, tb.height],
      relayCalls: [ra.json, rb.json].map((j) => ({ txId: j.txId, balanceMs: j.balanceMs, totalMs: j.totalMs, ttl: j.ttl })),
    };
  });

  it('a relay whose wallet is not synced answers 503 and balances nothing', async () => {
    const inc = await client.provedIncrement(env!, relayOpts, counterA);
    const dead = await startRelay({
      // The indexer's subscriptions, which the wallets sync with, go nowhere.
      env: { ...env!, indexerWs: 'ws://127.0.0.1:9/api/v4/graphql/ws' },
      stateDir: path.join(run, 'state-unsynced'),
      seed: GENESIS_SEED,
      waitSynced: false,
      logFile: path.join(run, 'relay-unsynced.log'),
    });
    try {
      const s = await dead.status();
      assert.equal(s.synced, false);
      const r = await fetch(`${dead.url}/relay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tx: hex(inc.bytes) }),
      });
      assert.equal(r.status, 503);
      assert.equal(r.headers.get('retry-after'), '10');
    } finally {
      await dead.stop();
    }
  });

  it('the synced state is on disk without keys, and a restart resumes from it', async () => {
    const file = path.join(stateDir, 'wallet-state.json');
    assert.ok(existsSync(file), 'the state file exists');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const text = readFileSync(file, 'utf8');
    const snap = JSON.parse(text);
    assert.equal(snap.format, 'umbra-evm-relay-wallet-state');
    for (const n of keyNeedles(GENESIS_SEED)) assert.ok(!text.includes(n), 'no key material in the state file');
    results.stateFileBytes = text.length;

    await relay.stop();
    const t0 = Date.now();
    relay = await startRelay({
      env: env!,
      stateDir,
      seed: GENESIS_SEED,
      extraEnv: { RELAY_TOKEN: TOKEN, RELAY_CORS_ORIGINS: ORIGIN },
      logFile: path.join(run, 'relay.log'),
    });
    const resumedMs = Date.now() - t0;
    const s = await relay.status(TOKEN);
    assert.equal(s.restoredFromDisk, true);
    assert.equal(s.synced, true);
    results.restartSyncMs = resumedMs;
    // And it still relays.
    const inc = await client.provedIncrement(env!, relayOpts, counterB);
    const r = await post(relay, '/relay', { tx: hex(inc.bytes) });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((await waitForTx(env!.indexerHttp, { identifier: r.json.txId })).status, 'SUCCESS');
  });

  it('a mnemonic and a Blockfrost project id read from an env file; the logs carry no word sequence, key, token or project id', async () => {
    const words = generateMnemonic(english, 256);
    const fakeProjectId = `preprod${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
    const secretsFile = path.join(run, 'secrets.env');
    writeFileSync(secretsFile, [`TEST_MNEMONIC=${words}`, `RELAY_BLOCKFROST_PROJECT_ID=${fakeProjectId}`].join('\n') + '\n', { mode: 0o600 });
    const second = await startRelay({
      env: env!,
      stateDir: path.join(run, 'state-mnemonic'),
      seed: '',
      extraEnv: {
        RELAY_MNEMONIC: '',
        RELAY_SECRETS_ENV_FILE: secretsFile,
        RELAY_MNEMONIC_VAR: 'TEST_MNEMONIC',
        RELAY_TOKEN: TOKEN,
      },
      logFile: path.join(run, 'relay-mnemonic.log'),
    });
    let s: Record<string, any>;
    try {
      s = await second.status(TOKEN);
      assert.equal(s.synced, true);
      // The project id rides in the indexer URLs' query; the requests are still counted.
      assert.ok(s.indexerRequests.httpRequests + s.indexerRequests.wsMessagesSent > 0, 'indexer requests counted');
      assert.notEqual(s.addresses.shielded, results.status && (results.status as any).addresses.shielded);
      // Bytes that fail make the relay log an error; it must not quote a secret either.
      const r = await post(second, '/relay', { tx: '00ff' });
      assert.equal(r.status, 400);
    } finally {
      await second.stop();
    }
    const w = words.split(' ');
    const triples = w.slice(0, -2).map((_, i) => w.slice(i, i + 3).join(' '));
    // Every line of every relay this file started: the log files hold each process's lines (the first relay, the
    // restarted one, the unsynced one and this one), not only those of the processes still referenced here.
    const logFiles = readdirSync(run).filter((f) => f.endsWith('.log'));
    assert.deepEqual(logFiles.sort(), ['relay-mnemonic.log', 'relay-unsynced.log', 'relay.log']);
    const allLogs = logFiles.map((f) => readFileSync(path.join(run, f), 'utf8')).join('\n');
    const logLines = allLogs.split('\n').filter(Boolean).length;
    assert.ok(logLines >= second.raw.length + relay.raw.length);
    for (const t of triples) assert.ok(!allLogs.includes(t), 'no mnemonic word sequence in a log line');
    for (const n of [...keyNeedles(GENESIS_SEED), TOKEN, fakeProjectId, env!.indexerHttp]) {
      assert.ok(!allLogs.includes(n), 'no key, token, project id or indexer URL in a log line');
    }
    const stateText = readFileSync(path.join(run, 'state-mnemonic', 'wallet-state.json'), 'utf8');
    for (const t of triples) assert.ok(!stateText.includes(t));
    results.mnemonicWallet = {
      synced: s.synced,
      indexerRequests: s.indexerRequests,
      logLines: second.raw.length,
      checkedLogFiles: logFiles,
      checkedLogLines: logLines,
      checkedTriples: triples.length,
    };
  });
});
