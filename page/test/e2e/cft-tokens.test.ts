// Two confidential tokens in one account, proving: the balances table's row per token, and Claim and Send on a token
// not in use. In Chromium with the EIP-1193 stub, two keys in their own browser profiles, through the page's host, a
// relay and the user's proof server, on a network with two standard tokens or more (on Preprod UmbraCFT-A and
// UmbraCFT-C): X is the first, Y the second. They register accounts and move a token, so they run only when asked, and
// in this order (each needs the one before):
//
//   scenario 1     wallet 1 registers for use with X (one token-key request), mints 100,000 base units of X to itself
//                  and claims them, then registers for use with Y (no signature). Y is in use; the balances table
//                  shows X's row (100,000, as last read) and Y's row (0), in the card's order
//   scenario 2     wallet 2 registers for use with Y, then with X (no second signature)
//   scenario 3     wallet 1, with Y in use, presses Send on X's row: the page switches to X (no signature, no
//                  transaction) and opens X's Send card with X's spendable amount; wallet 1 sends 2,500 to wallet 2
//   scenario 4     wallet 2 reads X (2,500 incoming), switches to Y (Mint tokens on Y's row, then Cancel), and presses
//                  Claim on X's row: the page switches to X and claims. The independent test: wallet 1's X row reads
//                  97,500 and wallet 2's 2,500 spendable, on the token's row in the card too, and UmbraDB (the mock, in
//                  this process) holds the same amounts
//
// Eight transactions. Runs only with E2E_PROVING=1 and the settings of cft.test.ts (E2E_RELAY_URL,
// E2E_RELAY_TOKEN_FILE, E2E_PROOF_SERVER, E2E_NETWORK, CFT_DIR, PAGE_HOST_PORT, PAGE_HOST_INDEXER_HTTP,
// PAGE_HOST_INDEXER_WS, PAGE_HOST_SECRETS_ENV_FILE, E2E_EVIDENCE_FILE, E2E_OPERATION_TIMEOUT_S, E2E_RELAY_FROM_NODE).

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { after, before, test } from 'node:test';

import { startMock, type RunningMock } from '../../../mock-umbradb/src/http.ts';
import { rpcUrlFor } from '../../../mock-umbradb/src/metamask.ts';
import { LIST_TOKENS_METHOD } from '../../../mock-umbradb/src/network.ts';
import { formatAmount } from '../../src/cft/amounts.ts';
import { standardTokens, type StandardToken } from '../../src/cft/standard-tokens.ts';
import { CFT_KIND } from '../../src/umbradb.ts';
import { StubWallet } from '../evm-stub.ts';
import { dumpStorage, fullValue, hits, mostInWindow, opOutcome, openPage, records, secretNeedles, startHost, upstreamStarts, type OpenPage, type RunningHost } from './harness.ts';
import { startRelayForwarder, type RelayForwarder } from './relay-forwarder.ts';

const enabled = process.env.E2E_PROVING === '1';
const skip = !enabled && 'set E2E_PROVING=1';

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`set ${name}`);
  return v;
}

let X: StandardToken;
let Y: StandardToken;
/** Base units as the page shows them, in the token's unit. */
const shown = (t: StandardToken, base: bigint): string => formatAmount(base, t.decimals);

let host: RunningHost;
let umbra: RunningMock;
let forwarder: RelayForwarder | undefined;
const evidence: Record<string, unknown> = { operations: [] };
const operations = evidence.operations as Record<string, unknown>[];
const opened: OpenPage[] = [];
const OPERATION_TIMEOUT_MS = Number(process.env.E2E_OPERATION_TIMEOUT_S ?? 3600) * 1000;

/** What the relay answered to the page's POSTs, in order, without the transactions' bytes. */
interface RelayAnswer {
  profile: string;
  path: string;
  txId?: string;
  txHash?: string;
  estimatedFeeSpecks?: string;
  declaredFeeSpecks?: string;
  feeRetries?: number;
}
const relayAnswers: RelayAnswer[] = [];

const settings = () => ({
  relayUrl: required('E2E_RELAY_URL'),
  proofServer: process.env.E2E_PROOF_SERVER?.trim() || 'http://localhost:6300',
  networkId: process.env.E2E_NETWORK?.trim() || 'undeployed',
  umbraUrl: umbra.url,
});
const pageRelayUrl = () => forwarder?.url ?? settings().relayUrl;

const relayToken = (): string | undefined => {
  const file = process.env.E2E_RELAY_TOKEN_FILE?.trim();
  return file ? readFileSync(file, 'utf8').trim() : undefined;
};

async function relayDust(): Promise<{ dust: string; dustSpecks: string }> {
  const token = relayToken();
  const res = await fetch(`${settings().relayUrl}/status`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const s = (await res.json()) as { balances: { dust: string; dustSpecks: string } };
  return { dust: s.balances.dust, dustSpecks: s.balances.dustSpecks };
}

before(async () => {
  if (!enabled) return;
  required('CFT_DIR');
  const tokens = standardTokens(process.env.E2E_NETWORK?.trim() || 'undeployed');
  if (tokens.length < 2) throw new Error('this file needs a network with two standard tokens (E2E_NETWORK=preprod)');
  [X, Y] = [tokens[0]!, tokens[1]!];
  const pass: Record<string, string> = {};
  for (const k of ['PAGE_HOST_PORT', 'PAGE_HOST_INDEXER_HTTP', 'PAGE_HOST_INDEXER_WS', 'PAGE_HOST_SECRETS_ENV_FILE', 'PAGE_HOST_BLOCKFROST_PROJECT_ID']) {
    if (process.env[k]?.trim()) pass[k] = process.env[k]!.trim();
  }
  host = await startHost(pass);
  umbra = await startMock({ host: '127.0.0.1', port: 0, corsOrigin: '*', log: () => {}, now: Date.now });
  if (process.env.E2E_RELAY_FROM_NODE === '1') forwarder = await startRelayForwarder(settings().relayUrl, new URL(host.url).origin);
  evidence.tokens = { X, Y };
  evidence.relayDustBefore = await relayDust();
  evidence.startedAt = new Date().toISOString();
});
after(async () => {
  if (!enabled) return;
  await Promise.all(opened.map((o) => o.close().catch(() => undefined)));
  evidence.finishedAt = new Date().toISOString();
  evidence.relayDustAfter = await relayDust().catch((e) => ({ error: String(e) }));
  await host.close();
  await umbra.close();
  await forwarder?.close();
  evidence.relayAnswers = relayAnswers;
  evidence.indexerRequests = {
    http: host.host.counts.indexerHttp,
    ws: host.host.counts.indexerWs,
    failed: host.host.counts.indexerFailed,
    mostInOneSecond: mostInWindow(upstreamStarts(host)),
  };
  if (process.env.E2E_EVIDENCE_FILE) writeFileSync(process.env.E2E_EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`);
});

/** A fresh browser profile for `stub`, connected, with the relay token in the tab's session, as Config keeps it. */
async function open(stub: StubWallet, profile: string): Promise<OpenPage> {
  const o = await openPage(host.url, stub, { ...settings(), relayUrl: pageRelayUrl() });
  opened.push(o);
  const relay = pageRelayUrl();
  o.page.on('response', (r) => {
    if (r.request().method() !== 'POST' || !r.url().startsWith(relay)) return;
    const path = new URL(r.url()).pathname;
    void r.json().then(
      (j: Record<string, unknown>) => relayAnswers.push({
        profile, path, txId: j.txId as string | undefined, txHash: j.txHash as string | undefined,
        estimatedFeeSpecks: j.estimatedFeeSpecks as string | undefined, declaredFeeSpecks: j.declaredFeeSpecks as string | undefined,
        feeRetries: j.feeRetries as number | undefined,
      }),
      () => relayAnswers.push({ profile, path }),
    );
  });
  const token = relayToken();
  if (token) {
    await o.page.evaluate((t) => sessionStorage.setItem('umbra-evm:relay-token', t), token);
    await o.page.reload();
    await o.page.waitForSelector('body[data-ready="true"]');
  }
  await o.page.click('#connect');
  await o.page.waitForSelector('#cftCard', { state: 'visible' });
  return o;
}

const relayCalls = (o: OpenPage, path: string) =>
  o.requests.filter((r) => r.method === 'POST' && r.url.startsWith(pageRelayUrl()) && new URL(r.url).pathname === path).length;
const proofCalls = (o: OpenPage) =>
  o.requests.filter((r) => r.method === 'POST' && new URL(r.url).origin === new URL(settings().proofServer).origin).length;

/** The page's operation panel and the end of its activity log, as text for a failure message. */
function pageState(o: OpenPage): Promise<string> {
  return o.page.evaluate(() => {
    const text = (id: string) => (document.getElementById(id)?.textContent ?? '').replace(/\s+/g, ' ').trim();
    const errors = ['opErr', 'cftErr', 'actErr', 'startErr'].map(text).filter(Boolean).join(' | ');
    return `operation "${text('opTitle')}", state "${text('opState')}"; steps: ${text('steps')}; errors: ${errors || 'none'}; activity log: ${text('entries').slice(-2000)}`;
  }).catch((e: unknown) => `(the page's state could not be read: ${String(e)})`);
}

/** Runs one page operation started by `start`, checks that it finished, and records its steps, requests and transactions. */
async function operation(o: OpenPage, profile: string, title: string, start: () => Promise<void>): Promise<Record<string, unknown>> {
  const before = { balance: relayCalls(o, '/balance'), submit: relayCalls(o, '/submit'), proofs: proofCalls(o), answers: relayAnswers.length };
  const started = Date.now();
  await start();
  try {
    await o.page.waitForFunction((t) => document.getElementById('opTitle')?.textContent === t, title, { timeout: 120_000 });
  } catch {
    assert.fail(`the page did not start "${title}" within 2 minutes: ${await pageState(o)}`);
  }
  const out = await opOutcome(o.page, OPERATION_TIMEOUT_MS).catch(async () => assert.fail(`"${title}" did not finish: ${await pageState(o)}`));
  if (out.state !== 'done') assert.fail(`${title}: ${out.error}; ${await pageState(o)}`);
  const submits = relayCalls(o, '/submit') - before.submit;
  const deadline = Date.now() + 10_000;
  while (relayAnswers.slice(before.answers).filter((a) => a.profile === profile && a.path === '/submit').length < submits && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const answers = relayAnswers.slice(before.answers).filter((a) => a.profile === profile);
  const record = {
    profile,
    title,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    steps: await o.page.$$eval('#steps li', (lis) => lis.map((li) => `${li.querySelector('.t')!.textContent}: ${li.querySelector('.state')!.textContent}`)),
    balances: relayCalls(o, '/balance') - before.balance,
    submits,
    proofRequests: proofCalls(o) - before.proofs,
    transactions: answers.filter((a) => a.path === '/balance').map((b, i) => {
      const s = answers.filter((a) => a.path === '/submit')[i];
      return { txHash: s?.txHash ?? b.txHash, estimatedFeeSpecks: b.estimatedFeeSpecks, declaredFeeSpecks: s?.declaredFeeSpecks ?? b.declaredFeeSpecks, feeRetries: s?.feeRetries, txId: s?.txId };
    }),
  };
  operations.push(record);
  return record;
}

/** The balances table's token rows once the page is free: address, amount, incoming line and each button's state. */
async function table(o: OpenPage): Promise<{ address: string; name: string; amount: string; incoming: string; buttons: string[] }[]> {
  await o.page.waitForFunction(() => !(document.getElementById('bRefresh') as HTMLButtonElement).disabled);
  return o.page.$$eval('#rows tr.cft', (trs) => trs.map((tr) => ({
    address: (tr as HTMLElement).dataset.address ?? '',
    name: tr.querySelector('td.tok b')!.textContent ?? '',
    amount: (tr.querySelector('td.amt .v')!.textContent ?? '').trim(),
    incoming: (tr.querySelector('td.amt small')!.textContent ?? '').trim(),
    buttons: [...tr.querySelectorAll('td.do button')].map((b) => `${b.textContent}:${(b as HTMLButtonElement).disabled ? 'disabled' : 'enabled'}`),
  })));
}

const tableRow = (o: OpenPage, t: StandardToken) => o.page.locator(`#rows tr.cft[data-address="${t.address}"]`);

/** The token's row in the card, which is closed on every load. */
async function cardRow(o: OpenPage, t: StandardToken) {
  if (!(await o.page.$eval('#cftBox', (d) => (d as HTMLDetailsElement).open))) await o.page.click('#cftHead');
  return o.page.locator(`#cftRows li[data-address="${t.address}"]`);
}

/** The token's state on its card row, once it reads `want` (10 s at most). */
async function cardState(o: OpenPage, t: StandardToken, want: string): Promise<string> {
  await cardRow(o, t);
  const sel = `#cftRows li[data-address="${t.address}"] .tok-state`;
  await o.page.waitForFunction(([s, w]) => document.querySelector(s)?.textContent === w, [sel, want] as const, { timeout: 10_000 }).catch(() => undefined);
  return (await o.page.textContent(sel)) ?? '';
}

/** The token in use, from the page's records. */
const inUse = async (o: OpenPage, stub: StubWallet): Promise<string> => ((await records(o.page, stub.address))['cft-token'] as { address: string }).address;

/** UmbraDB's balance of `t` for the wallet, through the JSON-RPC MetaMask reads. */
async function umbraBalance(o: OpenPage, evm: string, t: StandardToken): Promise<bigint> {
  const { apiKey } = (await records(o.page, evm)).umbradb as { apiKey: string };
  const rpc = async (method: string, params: unknown[]) => {
    const res = await fetch(rpcUrlFor(umbra.url, apiKey), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return ((await res.json()) as { result: unknown }).result;
  };
  const listed = (await rpc(LIST_TOKENS_METHOD, [evm])) as { kind: string; contractAddress: string; address: string; symbol: string; decimals: number }[];
  const entry = listed.find((e) => e.kind === CFT_KIND && e.contractAddress === t.address);
  assert.ok(entry, `UmbraDB lists ${t.symbol} for ${evm}`);
  assert.deepEqual([entry.symbol, entry.decimals], [t.symbol, t.decimals]);
  return BigInt((await rpc('eth_call', [{ to: entry.address, data: `0x70a08231${'0'.repeat(24)}${evm.slice(2)}` }, 'latest'])) as string);
}

const registerFor = (o: OpenPage, profile: string, t: StandardToken) =>
  operation(o, profile, `Register for use: ${t.name}`, async () => (await cardRow(o, t)).locator(':scope > button.act').click());

// Shared by the scenarios, in order.
let W1: { o: OpenPage; stub: StubWallet } | undefined;
let W2: { o: OpenPage; stub: StubWallet; account: string } | undefined;

test('scenario 1: wallet 1 holds X, then registers for use with Y; its table shows X\'s row and Y\'s row', { skip }, async () => {
  const stub = StubWallet.random();
  const o = await open(stub, 'W1');
  await registerFor(o, 'W1', X);
  assert.equal(stub.count('personal_sign'), 1, 'one token-key request');
  await (await cardRow(o, X)).locator(':scope > button.act').click();
  await o.page.waitForSelector(`#cftRows li[data-address="${X.address}"] #fMint`, { state: 'visible' });
  await operation(o, 'W1', `Mint ${shown(X, 100_000n)} ${X.symbol}`, async () => {
    await o.page.fill('#mintAmt', shown(X, 100_000n));
    await o.page.fill('#mintTo', '');
    await o.page.click('#bMint');
  });
  await operation(o, 'W1', `Claim ${shown(X, 100_000n)} ${X.symbol}`, () => tableRow(o, X).getByRole('button', { name: 'Claim' }).click());
  await registerFor(o, 'W1', Y);
  assert.equal(stub.count('personal_sign'), 1, 'no further signature');
  assert.equal(await inUse(o, stub), Y.address, 'Y in use');
  const rows = await table(o);
  assert.deepEqual(rows.map((r) => [r.address, r.name, r.amount, r.incoming, r.buttons]), [
    [X.address, X.name, shown(X, 100_000n), '', ['Send:enabled']],
    [Y.address, Y.name, shown(Y, 0n), '', ['Send:disabled']],
  ], 'both rows, in the card\'s order');
  evidence.wallet1Table = rows;
  W1 = { o, stub };
});

test('scenario 2: wallet 2 registers for use with Y, then with X', { skip }, async () => {
  assert.ok(W1, 'scenario 1 ran first');
  const stub = StubWallet.random();
  const o = await open(stub, 'W2');
  await registerFor(o, 'W2', Y);
  await registerFor(o, 'W2', X);
  assert.equal(stub.count('personal_sign'), 1, 'one token-key request');
  assert.equal(await inUse(o, stub), X.address);
  const account = await fullValue(o.page, `#cftRows li[data-address="${X.address}"] .tok-id`);
  assert.match(account, /^[0-9a-f]{64}$/);
  W2 = { o, stub, account };
});

test('scenario 3: wallet 1, with Y in use, presses Send on X\'s row: the page switches to X, opens X\'s Send card, and sends 2,500 to wallet 2', { skip }, async () => {
  assert.ok(W1 && W2, 'scenario 2 ran first');
  const { o, stub } = W1;
  const sw = await operation(o, 'W1', `Switch to ${X.name}`, () => tableRow(o, X).getByRole('button', { name: 'Send' }).click());
  assert.deepEqual(sw.steps, ['Read the token: found', 'Sign the token-key request: signed before', 'Read balances: read', 'Send the amounts to UmbraDB: sent']);
  assert.deepEqual([sw.balances, sw.submits, sw.proofRequests], [0, 0, 0], 'the switch proves and submits nothing');
  assert.equal(stub.count('personal_sign'), 1, 'and asks for no signature');
  assert.equal(await inUse(o, stub), X.address, 'X in use');
  await o.page.waitForSelector('#sendCard', { state: 'visible' });
  assert.equal((await o.page.textContent('#sendTitle'))!.trim(), `Send ${X.symbol}`);
  assert.match((await o.page.textContent('#sendHint'))!, new RegExp(`^You can send up to ${shown(X, 100_000n).replace('.', '\\.')} ${X.symbol}\\.`));
  evidence.sendCard = { title: (await o.page.textContent('#sendTitle'))!.trim(), hint: (await o.page.textContent('#sendHint'))!.trim() };
  await operation(o, 'W1', `Send ${shown(X, 2_500n)} ${X.symbol}`, async () => {
    await o.page.fill('#sendAmt', shown(X, 2_500n));
    await o.page.fill('#sendTo', W2!.account);
    await o.page.locator('#fSend button[type="submit"]').click();
  });
  const rows = await table(o);
  assert.deepEqual(rows.map((r) => [r.address, r.amount, r.incoming, r.buttons]), [
    [X.address, shown(X, 97_500n), '', ['Send:enabled']],
    [Y.address, shown(Y, 0n), '', ['Send:disabled']],
  ]);
  evidence.wallet1TableAfterSend = rows;
});

test('scenario 4 and the independent test: wallet 2, with Y in use, presses Claim on X\'s row; X reads 97,500 for wallet 1 and 2,500 for wallet 2, in the page and in UmbraDB', { skip }, async () => {
  assert.ok(W1 && W2, 'scenario 3 ran first');
  const { o, stub } = W2;
  await operation(o, 'W2', 'Read balances', () => o.page.click('#bRefresh'));
  assert.deepEqual((await table(o)).map((r) => [r.address, r.amount, r.incoming]), [
    [X.address, shown(X, 0n), `+ ${shown(X, 2_500n)} incoming`],
    [Y.address, shown(Y, 0n), ''],
  ]);
  // To Y: Mint tokens on Y's row switches to it (no signature, no transaction); the Mint form is not used.
  const sw = await operation(o, 'W2', `Switch to ${Y.name}`, async () => (await cardRow(o, Y)).locator(':scope > button.act').click());
  assert.deepEqual([sw.balances, sw.submits], [0, 0]);
  await o.page.click('#mintCancel');
  await o.page.waitForSelector('#fMint', { state: 'detached' });
  assert.equal(await inUse(o, stub), Y.address, 'Y in use');
  const before = await table(o);
  assert.deepEqual(before.map((r) => [r.address, r.amount, r.incoming, r.buttons]), [
    [X.address, shown(X, 0n), `+ ${shown(X, 2_500n)} incoming`, ['Claim:enabled', 'Send:disabled']],
    [Y.address, shown(Y, 0n), '', ['Send:disabled']],
  ], 'X as last read: its incoming amount, and Claim');
  const cl = await operation(o, 'W2', `Claim ${shown(X, 2_500n)} ${X.symbol}`, () => tableRow(o, X).getByRole('button', { name: 'Claim' }).click());
  assert.deepEqual(cl.steps, [
    'Read the token: found', 'Sign the token-key request: signed before', 'Read the amounts: read',
    'Claim the incoming amount: accepted', 'Read balances: read', 'Send the amounts to UmbraDB: sent',
  ]);
  assert.deepEqual([cl.balances, cl.submits], [1, 1], 'one transaction: sweep');
  assert.equal(stub.count('personal_sign'), 1, 'no further signature');
  assert.equal(await inUse(o, stub), X.address, 'X in use');
  const rows2 = await table(o);
  assert.deepEqual(rows2.map((r) => [r.address, r.amount, r.incoming, r.buttons]), [
    [X.address, shown(X, 2_500n), '', ['Send:enabled']],
    [Y.address, shown(Y, 0n), '', ['Send:disabled']],
  ], 'wallet 2\'s X row: 2,500 spendable');
  const card1 = `spendable ${shown(X, 97_500n)} · incoming ${shown(X, 0n)}`;
  const card2 = `spendable ${shown(X, 2_500n)} · incoming ${shown(X, 0n)}`;
  assert.equal(await cardState(W1.o, X, card1), card1, 'wallet 1 in the card');
  assert.equal(await cardState(o, X, card2), card2, 'wallet 2 in the card');
  const umbra1 = await umbraBalance(W1.o, W1.stub.address, X);
  const umbra2 = await umbraBalance(o, stub.address, X);
  assert.equal(umbra1, 97_500n);
  assert.equal(umbra2, 2_500n);
  const needles = secretNeedles();
  for (const p of [W1.o, o]) assert.equal(hits(needles, await dumpStorage(p.page)), 0, 'no mnemonic or key in the browser storage');
  evidence.wallet2TableBeforeClaim = before;
  evidence.wallet2TableAfterClaim = rows2;
  evidence.independentTest = {
    unit: `base units; the page shows them with ${X.decimals} decimals`,
    wallet1: { table: shown(X, 97_500n), card: card1, umbradb: umbra1.toString() },
    wallet2: { table: shown(X, 2_500n), card: card2, umbradb: umbra2.toString() },
  };
});
