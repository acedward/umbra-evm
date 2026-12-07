// The scenarios that prove: stories 1 and 2 in Chromium with the EIP-1193 stub, through the page's host, a relay and
// the user's proof server, on a localnet or on Preprod. They create accounts and move tokens, so they run only when
// asked, and in this order (each needs the one before):
//
//   story 1, scenario 1   a new account: 15 transactions accepted, the address shown; a reload shows it again
//                         without a signature (scenario 4)
//   story 2, scenario 1   the deposit script deposits 5 of a shielded token; the page finds the coin and its Merkle index
//   story 2, scenarios 3, 4  a withdrawal rejected in the wallet, or signed by another address: no proof, no submission
//   story 2, scenario 2   withdraw 2 to the depositing wallet's shielded address; the change is recorded; 3 remain;
//                         the depositing wallet ends 3 lower than before the deposit (the independent test)
//   story 1, scenario 3   a deployment stopped after 3 transactions; after a reload the page says what is known of it,
//                         and Create account deploys a new account
//
// Runs only with E2E_PROVING=1 and:
//   E2E_RELAY_URL          the relay; E2E_RELAY_TOKEN_FILE a file holding its bearer token when it needs one (the page
//                          keeps it in the tab's session)
//   E2E_PROOF_SERVER       the user's proof server (default http://localhost:6300)
//   E2E_NETWORK            the network id (default undeployed)
//   PAGE_HOST_PORT, PAGE_HOST_INDEXER_HTTP, PAGE_HOST_INDEXER_WS, PAGE_HOST_SECRETS_ENV_FILE  passed to the page's
//                          host (a fixed port gives the origin the relay's RELAY_CORS_ORIGINS must list)
//   E2E_DEPOSIT_BUNDLE     the bundled deposit script (test/deposit/build.mjs); its DEPOSIT_* settings come from this
//                          environment
//   E2E_DEPOSIT_TOKEN      the shielded token type the depositing wallet deposits (64 hex)
//   E2E_DEPOSIT_LOG        (optional) a file the deposit script's output is appended to
//   E2E_EVIDENCE_FILE      (optional) where the counts of the run are written as JSON

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { after, before, test } from 'node:test';

import { StubWallet } from '../evm-stub.ts';
import { dumpStorage, hits, mostInWindow, opOutcome, openPage, records, secretNeedles, startHost, upstreamStarts, type OpenPage, type RunningHost } from './harness.ts';

const enabled = process.env.E2E_PROVING === '1';
const skip = !enabled && 'set E2E_PROVING=1';
const CREATION_TXS = 15;

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`set ${name}`);
  return v;
}

let host: RunningHost;
const evidence: Record<string, unknown> = {};
/** Every browser this file opened: a failed test leaves its page open, and the host waits for its connections. */
const opened: OpenPage[] = [];
before(async () => {
  if (!enabled) return;
  const pass: Record<string, string> = {};
  for (const k of ['PAGE_HOST_PORT', 'PAGE_HOST_INDEXER_HTTP', 'PAGE_HOST_INDEXER_WS', 'PAGE_HOST_SECRETS_ENV_FILE', 'PAGE_HOST_BLOCKFROST_PROJECT_ID']) {
    if (process.env[k]?.trim()) pass[k] = process.env[k]!.trim();
  }
  host = await startHost(pass);
});
after(async () => {
  if (!enabled) return;
  await Promise.all(opened.map((o) => o.close().catch(() => undefined)));
  await host.close();
  evidence.indexerRequests = {
    http: host.host.counts.indexerHttp,
    ws: host.host.counts.indexerWs,
    failed: host.host.counts.indexerFailed,
    mostInOneSecond: mostInWindow(upstreamStarts(host)),
  };
  if (process.env.E2E_EVIDENCE_FILE) writeFileSync(process.env.E2E_EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`);
});

const settings = () => ({
  relayUrl: required('E2E_RELAY_URL'),
  proofServer: process.env.E2E_PROOF_SERVER?.trim() || 'http://localhost:6300',
  networkId: process.env.E2E_NETWORK?.trim() || 'undeployed',
});

/** The page with the relay token in the tab's session, as Config keeps it. */
async function open(stub: StubWallet): Promise<OpenPage> {
  const o = await openPage(host.url, stub, settings());
  opened.push(o);
  const tokenFile = process.env.E2E_RELAY_TOKEN_FILE?.trim();
  const token = tokenFile ? readFileSync(tokenFile, 'utf8').trim() : undefined;
  if (token) {
    await o.page.evaluate((t) => sessionStorage.setItem('umbra-evm:relay-token', t), token);
    await o.page.reload();
    await o.page.waitForSelector('body[data-ready="true"]');
  }
  return o;
}

const relayCalls = (o: OpenPage, path: string) =>
  o.requests.filter((r) => r.method === 'POST' && r.url.startsWith(settings().relayUrl) && new URL(r.url).pathname === path).length;
const proofCalls = (o: OpenPage) =>
  o.requests.filter((r) => r.method === 'POST' && new URL(r.url).origin === new URL(settings().proofServer).origin).length;

async function outcomeOf(o: OpenPage, title: string | RegExp, timeout = 60 * 60_000) {
  await o.page.waitForFunction(
    ([src, flags]) => new RegExp(src!, flags).test(document.getElementById('opTitle')?.textContent ?? ''),
    typeof title === 'string' ? [`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, ''] : [title.source, title.flags],
    { timeout },
  );
  return opOutcome(o.page, timeout);
}

/** Runs the bundled deposit script; resolves with its RESULT object. */
function depositScript(args: string[]): Promise<Record<string, any>> {
  const bundle = required('E2E_DEPOSIT_BUNDLE');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bundle, ...args], { cwd: dirname(bundle), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const take = (b: Buffer) => {
      out += b.toString('utf8');
      if (process.env.E2E_DEPOSIT_LOG) appendFileSync(process.env.E2E_DEPOSIT_LOG, b);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('close', (code) => {
      const line = out.split('\n').find((l) => l.startsWith('RESULT '));
      if (code === 0 && line) resolve(JSON.parse(line.slice('RESULT '.length)));
      else reject(new Error(`the deposit script exited ${code}: ${out.split('\n').filter((l) => l.startsWith('FAILED ')).join(' ') || 'no result'}`));
    });
  });
}

// The account of story 1, used by story 2.
let account: { o: OpenPage; stub: StubWallet; address: string } | undefined;

test('story 1 scenario 1: a new account, 15 transactions through the relay; scenario 4: shown again after a reload', { skip }, async () => {
  const stub = StubWallet.random();
  const o = await open(stub);
  const started = Date.now();
  await o.page.click('#create');
  const out = await outcomeOf(o, 'Creating your Midnight account');
  assert.equal(out.state, 'done', out.error);
  assert.equal(stub.count('personal_sign'), 2);
  assert.equal(stub.count('eth_signTypedData_v4'), 0);
  assert.equal(relayCalls(o, '/submit'), CREATION_TXS);
  assert.equal(relayCalls(o, '/balance'), CREATION_TXS);
  assert.match((await o.page.textContent('#opSummary')) ?? '', new RegExp(`deployed: ${CREATION_TXS} transactions accepted`));
  const address = ((await o.page.textContent('#acct')) ?? '').trim();
  assert.match(address, /^[0-9a-f]{64}$/);
  const rec = await records(o.page, stub.address);
  const deployment = rec.deployment as { state: string; address: string; submitted: string[] };
  assert.equal(deployment.state, 'done');
  assert.equal(deployment.address, address);
  assert.equal(deployment.submitted.length, CREATION_TXS);
  // The maintenance key is deleted once the last wave has retired the authority.
  const idb = (JSON.parse(await dumpStorage(o.page)) as { idb: Record<string, Record<string, unknown[]>> }).idb[`umbra-evm:${stub.address}`]!;
  assert.deepEqual(idb['signing-keys'], [], 'no signing key left');
  evidence.creation = { seconds: Math.round((Date.now() - started) / 1000), submits: relayCalls(o, '/submit'), proofs: proofCalls(o) };

  // Scenario 4: the page opened again shows the account without deploying or signing.
  const submits = relayCalls(o, '/submit');
  await o.page.reload();
  await o.page.waitForFunction((a) => document.getElementById('acct')?.textContent === a, address, { timeout: 120_000 });
  assert.equal(stub.count('personal_sign'), 2);
  assert.equal(relayCalls(o, '/submit'), submits);
  account = { o, stub, address };
});

let tokenType = '';
let walletBefore = 0n;
let shieldedAddress = '';

test('story 2 scenario 1: the deposit script deposits 5; the page shows the coin with its Merkle index', { skip }, async () => {
  assert.ok(account, 'story 1 scenario 1 ran first');
  const { o, stub, address } = account;
  tokenType = required('E2E_DEPOSIT_TOKEN').toLowerCase();
  const balance = await depositScript(['balance']);
  shieldedAddress = balance.shieldedAddress;
  walletBefore = BigInt(balance.shielded[tokenType] ?? '0');
  assert.ok(walletBefore >= 5n, 'the depositing wallet holds at least 5 of the token type');

  // The encryption key the user gives the sender, from Receive.
  await o.page.click('#bReceive');
  const shown = await o.page.$$eval('#addrs .addr', (els) => els.map((e) => [e.querySelector('b span')!.textContent, e.querySelector('code')!.textContent]));
  const encKey = shown.find(([t]) => t === 'Account encryption key')![1]!;
  assert.equal(shown.find(([t]) => t === 'Passport account address')![1], address);

  const deposit = await depositScript(['deposit', address, encKey!, tokenType, '5']);
  assert.equal(BigInt(deposit.walletAfter), walletBefore - 5n);
  evidence.deposit = { txId: deposit.txId, seconds: deposit.seconds };

  await o.page.click('#bRefresh');
  assert.equal((await outcomeOf(o, 'Read balances')).state, 'done');
  const coins = (await records(o.page, stub.address)).coins as { colorHex: string; value: string; mtIndex?: string; spent: boolean }[];
  const coin = coins.find((c) => c.colorHex === tokenType);
  assert.ok(coin, 'the inbox entry decrypts to the coin');
  assert.equal(coin.value, '5');
  assert.equal(coin.spent, false);
  assert.match(coin.mtIndex ?? '', /^\d+$/, 'its Merkle index was found in the depositing transaction');
  const row = o.page.locator('#rows tr', { hasText: `S${tokenType.slice(0, 6).toUpperCase()}` });
  assert.equal(await row.locator('td.amt').textContent(), '5');
});

/** Opens Send for the token and submits `amount` to `to`. */
async function send(o: OpenPage, amount: string, to: string): Promise<void> {
  const symbol = `S${tokenType.slice(0, 6).toUpperCase()}`;
  await o.page.locator('#rows tr', { hasText: symbol }).getByRole('button', { name: 'Send' }).click();
  await o.page.fill('#sendAmt', amount);
  await o.page.fill('#sendTo', to);
  await o.page.locator('#fSend button[type="submit"]').click();
}

test('story 2 scenarios 3 and 4: a rejected or foreign approval makes no proof and submits nothing', { skip }, async () => {
  assert.ok(account && shieldedAddress, 'story 2 scenario 1 ran first');
  const { o, stub } = account;
  for (const mode of ['reject-typed', 'other-signer'] as const) {
    const proofs = proofCalls(o);
    const submits = relayCalls(o, '/submit');
    stub.mode = mode;
    await send(o, '2', shieldedAddress);
    const out = await outcomeOf(o, /^Send 2 /);
    assert.equal(out.state, 'stopped', mode);
    assert.equal(proofCalls(o), proofs, `${mode}: no proof`);
    assert.equal(relayCalls(o, '/submit'), submits, `${mode}: nothing submitted`);
  }
  stub.mode = 'normal';
});

test('story 2 scenario 2 and the independent test: withdraw 2, change recorded, 3 left; the wallet ends 3 lower', { skip }, async () => {
  assert.ok(account && shieldedAddress, 'story 2 scenario 1 ran first');
  const { o, stub } = account;
  const typed = stub.count('eth_signTypedData_v4');
  await send(o, '2', shieldedAddress);
  const out = await outcomeOf(o, /^Send 2 /);
  assert.equal(out.state, 'done', out.error);
  // Two approvals: the payment, then keeping the change.
  const approvals = stub.calls.filter((c) => c.method === 'eth_signTypedData_v4').slice(typed);
  assert.equal(approvals.length, 2);
  const payment = JSON.parse(String((approvals[0]!.params as unknown[])[1]));
  assert.equal(payment.primaryType, 'WithdrawShielded');
  assert.equal(payment.message.amount, '2');
  assert.equal(payment.message.coinValue, '5');
  assert.equal(payment.message.change, '3');
  assert.match(JSON.stringify(payment.message), new RegExp(`S${tokenType.slice(0, 6).toUpperCase()}`));

  const rec = await records(o.page, stub.address);
  assert.equal(rec['pending-change'], undefined, 'the change is recorded');
  const coins = (rec.coins as { colorHex: string; value: string; spent: boolean; mtIndex?: string }[]).filter((c) => c.colorHex === tokenType);
  assert.deepEqual(coins.map((c) => [c.value, c.spent]).sort(), [['3', false], ['5', true]]);
  assert.match(coins.find((c) => !c.spent)!.mtIndex ?? '', /^\d+$/);

  const balance = await depositScript(['balance']);
  const walletAfter = BigInt(balance.shielded[tokenType] ?? '0');
  assert.equal(walletAfter, walletBefore - 3n, 'the depositing wallet ends 3 lower than before the deposit');
  evidence.withdraw = { walletBeforeMinusAfter: (walletBefore - walletAfter).toString(), approvals: approvals.length };

  const needles = secretNeedles();
  assert.equal(hits(needles, await dumpStorage(o.page)), 0, 'no mnemonic or key in the browser storage');
  await o.close();
});

test('story 1 scenario 3: a deployment stopped after 3 transactions is described, and a new account is deployed', { skip }, async () => {
  const stub = StubWallet.random();
  const o = await open(stub);
  try {
    let submits = 0;
    await o.context.route(`${settings().relayUrl}/submit`, (route) => (++submits > 3 ? route.abort('connectionfailed') : route.continue()));
    await o.page.click('#create');
    const stopped = await outcomeOf(o, 'Creating your Midnight account');
    assert.equal(stopped.state, 'stopped');
    const first = (await records(o.page, stub.address)).deployment as { state: string; address?: string; submitted: string[] };
    assert.equal(first.submitted.length, 3);
    assert.match(first.address ?? '', /^[0-9a-f]{64}$/);

    await o.context.unroute(`${settings().relayUrl}/submit`);
    await o.page.reload();
    await o.page.waitForSelector('body[data-ready="true"]');
    await o.page.waitForFunction(() => !document.getElementById('startErr')!.hidden, undefined, { timeout: 120_000 });
    assert.match((await o.page.textContent('#startErr')) ?? '', new RegExp(`An earlier attempt stopped after 3 of ${CREATION_TXS} transactions \\(contract ${first.address!.slice(0, 10)}…${first.address!.slice(-6)}\\)`));

    const before = relayCalls(o, '/submit');
    await o.page.click('#create');
    const out = await outcomeOf(o, 'Creating your Midnight account');
    assert.equal(out.state, 'done', out.error);
    assert.equal(relayCalls(o, '/submit') - before, CREATION_TXS);
    const address = ((await o.page.textContent('#acct')) ?? '').trim();
    assert.notEqual(address, first.address);
    const rec = await records(o.page, stub.address);
    assert.ok(JSON.stringify(rec['earlier-attempts']).includes(first.address!), 'the earlier attempt is kept');
    evidence.stoppedThenNew = { firstSubmitted: first.submitted.length, newAccountSubmits: relayCalls(o, '/submit') - before };
  } finally {
    await o.close();
  }
});
