// The confidential token's scenarios that prove (story 3): in Chromium with the EIP-1193 stub, two keys in their own
// browser profiles, through the page's host, a relay and the user's proof server, on a localnet or on Preprod. They
// register accounts and move a token, so they run only when asked, and in this order (each needs the one before):
//
//   scenario 1     profile A presses Register for use on the token, which the page does not deploy: on a network with
//                  standard tokens the row of E2E_CFT_TOKEN, or of the first one (UmbraCFT-A on Preprod); elsewhere an
//                  UmbraCft token with 6 decimals that this file deploys first (cft-deploy.ts), through "Use another
//                  token by its address".
//                  One action: the token is read, one token-key request is signed, and the account registers
//   scenario 2     A presses Mint tokens, mints 100,000 base units to itself and claims: 100,000 spendable
//   scenario 3     profile B (another key) registers for use and is offered Mint tokens too; A sends 2,500 to B's id
//                  to receive. The independent test: A reads 97,500 spendable, B 2,500 incoming, in the balances
//                  table and on the token's row in the card; UmbraDB (the mock, in this process) holds the same
//                  amounts for both wallets
//   scenario 4     a fresh profile with A's key registers for use: the same id and amounts, and no transaction
//
// The page shows and takes amounts in the token's unit: with 6 decimals, 100,000 base units are 0.1; with 0 decimals
// (UmbraCFT-C), 100000.
//
// Each operation also checks its circuit files: each prover key is downloaded at most once by one open page, and its
// activity-log line ends after the last byte with the MiB and the seconds; the page host sends nothing large besides.
//
// Runs only with E2E_PROVING=1 and the settings of proving.test.ts (E2E_RELAY_URL, E2E_RELAY_TOKEN_FILE,
// E2E_PROOF_SERVER, E2E_NETWORK, PAGE_HOST_PORT, PAGE_HOST_INDEXER_HTTP, PAGE_HOST_INDEXER_WS,
// PAGE_HOST_SECRETS_ENV_FILE), and:
//   CFT_DIR            the UmbraCft build (the host serves its circuit files; a deployment reads its contract)
//   E2E_EVIDENCE_FILE  (optional) where the run's transactions, declared fees, times and counts are written as JSON
//   E2E_OPERATION_TIMEOUT_S  (optional) how long one operation may take, 3600 by default
//   E2E_CFT_TOKEN      (optional) the symbol of the network's standard token to use, e.g. UmbraCFT-C; the first one
//                      by default
//   E2E_RELAY_FROM_NODE=1  (optional) for a relay whose RELAY_CORS_ORIGINS does not list this host's origin (one
//                      started for another page): the page's relay setting is a forwarder in this process
//                      (relay-forwarder.ts) that sends the page's relay requests on without the browser's Origin

import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { startMock, type RunningMock } from '../../../mock-umbradb/src/http.ts';
import { rpcUrlFor } from '../../../mock-umbradb/src/metamask.ts';
import { LIST_TOKENS_METHOD } from '../../../mock-umbradb/src/network.ts';
import { formatAmount } from '../../src/cft/amounts.ts';
import { accountIdOf } from '../../src/cft/keys.ts';
import { standardTokens } from '../../src/cft/standard-tokens.ts';
import { CFT_KIND } from '../../src/umbradb.ts';
import { hexToBytes } from '../../vendor/passport/src/wallet/hex.js';
import { SoftwareEvmWallet } from '../../vendor/passport/src/wallet/signer-evm-k256.js';
import { StubWallet } from '../evm-stub.ts';
import { deployToken } from './cft-deploy.ts';
import { dumpStorage, fullValue, hits, mostInWindow, opOutcome, openPage, records, secretNeedles, startHost, upstreamStarts, type OpenPage, type RunningHost } from './harness.ts';
import { startRelayForwarder, type RelayForwarder } from './relay-forwarder.ts';

const enabled = process.env.E2E_PROVING === '1';
const skip = !enabled && 'set E2E_PROVING=1';

/** The token of this run: the network's standard token E2E_CFT_TOKEN or its first, or one deployed by `deployToken`. */
let TOKEN: { address: string; name: string; symbol: string; decimals: number; standard: boolean } | undefined;
const LOCAL_TOKEN = { name: 'UmbraCft local test', symbol: 'UmbraCFT-L', decimals: 6 };
/** Base units as the page shows them, with the token's decimals: 100000 with 6 is "0.1". */
const shown = (base: bigint): string => formatAmount(base, TOKEN!.decimals);

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`set ${name}`);
  return v;
}

let host: RunningHost;
let umbra: RunningMock;
let forwarder: RelayForwarder | undefined;
const evidence: Record<string, unknown> = { operations: [] };
const operations = evidence.operations as Record<string, unknown>[];
/** Every browser this file opened: a failed test leaves its page open, and the host waits for its connections. */
const opened: OpenPage[] = [];
/** How long one operation may take (proofs included): E2E_OPERATION_TIMEOUT_S seconds, 60 minutes by default. */
const OPERATION_TIMEOUT_MS = Number(process.env.E2E_OPERATION_TIMEOUT_S ?? 3600) * 1000;

/** What the relay answered to the page's POSTs, in order, without the transactions' bytes. */
interface RelayAnswer {
  profile: string;
  path: string;
  at: number;
  txId?: string;
  txHash?: string;
  identifiers?: string[];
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
/** The relay URL the page uses: the forwarder when there is one, else the relay. */
const pageRelayUrl = () => forwarder?.url ?? settings().relayUrl;

const relayToken = (): string | undefined => {
  const file = process.env.E2E_RELAY_TOKEN_FILE?.trim();
  return file ? readFileSync(file, 'utf8').trim() : undefined;
};

/** The relay's DUST balance, from its `/status`. */
async function relayDust(): Promise<{ dust: string; dustSpecks: string }> {
  const token = relayToken();
  const res = await fetch(`${settings().relayUrl}/status`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const s = (await res.json()) as { balances: { dust: string; dustSpecks: string } };
  return { dust: s.balances.dust, dustSpecks: s.balances.dustSpecks };
}

before(async () => {
  if (!enabled) return;
  required('CFT_DIR');
  const pass: Record<string, string> = {};
  for (const k of ['PAGE_HOST_PORT', 'PAGE_HOST_INDEXER_HTTP', 'PAGE_HOST_INDEXER_WS', 'PAGE_HOST_SECRETS_ENV_FILE', 'PAGE_HOST_BLOCKFROST_PROJECT_ID']) {
    if (process.env[k]?.trim()) pass[k] = process.env[k]!.trim();
  }
  host = await startHost(pass);
  umbra = await startMock({ host: '127.0.0.1', port: 0, corsOrigin: '*', log: () => {}, now: Date.now });
  if (process.env.E2E_RELAY_FROM_NODE === '1') forwarder = await startRelayForwarder(settings().relayUrl, new URL(host.url).origin);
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

/** A fresh browser profile for `stub`, with the relay token in the tab's session, as Config keeps it. */
async function open(stub: StubWallet, profile: string): Promise<OpenPage> {
  const o = await openPage(host.url, stub, { ...settings(), relayUrl: pageRelayUrl() });
  opened.push(o);
  const relay = pageRelayUrl();
  o.page.on('response', (r) => {
    if (r.request().method() !== 'POST' || !r.url().startsWith(relay)) return;
    const path = new URL(r.url()).pathname;
    void r.json().then(
      (j: Record<string, unknown>) => relayAnswers.push({
        profile, path, at: Date.now(),
        txId: j.txId as string | undefined, txHash: j.txHash as string | undefined,
        identifiers: j.identifiers as string[] | undefined, estimatedFeeSpecks: j.estimatedFeeSpecks as string | undefined,
        declaredFeeSpecks: j.declaredFeeSpecks as string | undefined, feeRetries: j.feeRetries as number | undefined,
      }),
      () => relayAnswers.push({ profile, path, at: Date.now() }),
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

/** Waits for the page to start the operation `title` (2 minutes at most) and to finish it (`timeout`). */
async function outcomeOf(o: OpenPage, title: string, timeout = OPERATION_TIMEOUT_MS) {
  try {
    await o.page.waitForFunction((t) => document.getElementById('opTitle')?.textContent === t, title, { timeout: 120_000 });
  } catch {
    assert.fail(`the page did not start "${title}" within 2 minutes: ${await pageState(o)}`);
  }
  try {
    return await opOutcome(o.page, timeout);
  } catch {
    return assert.fail(`"${title}" did not finish within ${timeout / 1000} s: ${await pageState(o)}`);
  }
}

/** The activity log's lines from line `from` on: the call and its result (a mark line has no result). */
const logLines = (o: OpenPage, from: number) =>
  o.page.$$eval('#entries .entry', (es, f) => es.slice(f).map((e) => ({ what: e.querySelector('.what')?.textContent ?? '', res: e.querySelector('.res')?.textContent ?? '' })), from);

/** The prover keys each open page has downloaded: the page keeps a circuit's files until it is reloaded. */
const downloaded = new WeakMap<OpenPage, Set<string>>();

/**
 * The prover keys the operation downloaded (one line each, ended after its last byte), the circuits it proved, and
 * the page host's `/zk/` bytes: each prover key at most once per page, and nothing else large.
 */
async function circuitFiles(o: OpenPage, title: string, from: number, zkBefore: number) {
  const lines = await logLines(o, from);
  const proverKeys = lines.filter((l) => l.what.startsWith('page host · GET keys/')).map((l) => ({ file: l.what.slice('page host · GET '.length), result: l.res }));
  const proofs = lines.filter((l) => /\/prove · /.test(l.what)).map((l) => l.what.split(' · ').at(-1)!);
  const seen = downloaded.get(o) ?? new Set<string>();
  downloaded.set(o, seen);
  for (const k of proverKeys) {
    assert.match(k.result, /^200 · \d+ MiB in [0-9.]+ s · \d+ ms$/, `${title}: ${k.file} ended after its last byte`);
    assert.ok(!seen.has(k.file), `${title}: ${k.file} downloaded again by the same page`);
    seen.add(k.file);
  }
  const bytes = host.host.counts.zkBytes - zkBefore;
  const keyBytes = proverKeys.reduce((n, k) => n + statSync(join(required('CFT_DIR'), 'contract', 'managed', k.file)).size, 0);
  assert.ok(bytes >= keyBytes && bytes - keyBytes < 2 ** 20, `${title}: the page host sent ${bytes} bytes of circuit files for ${keyBytes} bytes of prover keys`);
  return { bytesBefore: zkBefore, bytesAfter: zkBefore + bytes, bytes, proverKeys, proofs };
}

/** Runs one page operation started by `start`, checks it finished, and records its time, requests and transactions. */
async function operation(o: OpenPage, profile: string, title: string, start: () => Promise<void>): Promise<Record<string, unknown>> {
  const before = {
    balance: relayCalls(o, '/balance'), submit: relayCalls(o, '/submit'), proofs: proofCalls(o), answers: relayAnswers.length,
    zkBytes: host.host.counts.zkBytes, lines: await o.page.$$eval('#entries .entry', (es) => es.length),
  };
  const started = Date.now();
  await start();
  const out = await outcomeOf(o, title);
  if (out.state !== 'done') assert.fail(`${title}: ${out.error}; ${await pageState(o)}`);
  // The relay's answers are read asynchronously: wait until each submit has its answer.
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
    balances: relayCalls(o, '/balance') - before.balance,
    submits,
    proofRequests: proofCalls(o) - before.proofs,
    circuitFiles: await circuitFiles(o, title, before.lines, before.zkBytes),
    // The relay's /submit answer names the transaction it submitted: another one than /balance returned when the node
    // refused that one for its fee and the relay balanced it again.
    transactions: answers.filter((a) => a.path === '/balance').map((b, i) => {
      const s = answers.filter((a) => a.path === '/submit')[i];
      return {
        txHash: s?.txHash ?? b.txHash,
        identifiers: b.identifiers,
        estimatedFeeSpecks: b.estimatedFeeSpecks,
        declaredFeeSpecks: s?.declaredFeeSpecks ?? b.declaredFeeSpecks,
        feeRetries: s?.feeRetries,
        txId: s?.txId,
      };
    }),
  };
  operations.push(record);
  return record;
}

/** The token row of the balances table once the operation has released the page: the amounts and each button's state. */
async function tokenRow(o: OpenPage): Promise<{ spendable: string; incoming: string; buttons: string[] }> {
  await o.page.waitForFunction(() => !(document.getElementById('bRefresh') as HTMLButtonElement).disabled);
  const row = o.page.locator('#rows tr.cft');
  return {
    spendable: ((await row.locator('td.amt .v').textContent()) ?? '').trim(),
    incoming: ((await row.locator('td.amt small').textContent()) ?? '').trim(),
    buttons: await row.locator('td.do button').evaluateAll((bs) => bs.map((b) => `${b.textContent!.trim()}:${(b as HTMLButtonElement).disabled ? 'disabled' : 'enabled'}`)),
  };
}

const clickRow = (o: OpenPage, name: string) => o.page.locator('#rows tr.cft').getByRole('button', { name }).click();

/** UmbraDB's answer for the wallet: the token's entry and its balance through the JSON-RPC MetaMask reads. */
async function umbraBalance(o: OpenPage, evm: string, token: string): Promise<bigint> {
  const { apiKey } = (await records(o.page, evm)).umbradb as { apiKey: string };
  const rpc = async (method: string, params: unknown[]) => {
    const res = await fetch(rpcUrlFor(umbra.url, apiKey), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return ((await res.json()) as { result: unknown }).result;
  };
  const listed = (await rpc(LIST_TOKENS_METHOD, [evm])) as { kind: string; contractAddress: string; address: string; symbol: string; decimals: number }[];
  const entry = listed.find((t) => t.kind === CFT_KIND && t.contractAddress === token);
  assert.ok(entry, `UmbraDB lists the token for ${evm}`);
  assert.deepEqual([entry.symbol, entry.decimals], [TOKEN!.symbol, TOKEN!.decimals]);
  return BigInt((await rpc('eth_call', [{ to: entry.address, data: `0x70a08231${'0'.repeat(24)}${evm.slice(2)}` }, 'latest'])) as string);
}

// Shared by the scenarios, in order.
const skA = SoftwareEvmWallet.generate().sk;
let A: { o: OpenPage; stub: StubWallet; account: string } | undefined;
let B: { o: OpenPage; stub: StubWallet; account: string } | undefined;

/** The token's row in the card, which is closed on every load. */
async function cardRow(o: OpenPage) {
  if (!(await o.page.$eval('#cftBox', (d) => (d as HTMLDetailsElement).open))) await o.page.click('#cftHead');
  return o.page.locator(`#cftRows li[data-address="${TOKEN!.address}"]`);
}

/** The token row's one button, and the id to receive it shows (empty before registering). */
async function cardState(o: OpenPage): Promise<{ button: string; id: string }> {
  const row = await cardRow(o);
  return {
    button: ((await row.locator(':scope > button.act').textContent()) ?? '').trim(),
    id: (await row.locator('.tok-id').count()) ? await fullValue(o.page, `#cftRows li[data-address="${TOKEN!.address}"] .tok-id`) : '',
  };
}

/** The token's row state in the card, "spendable X · incoming Y", once it reads `want` (10 s at most). */
async function cardAmounts(o: OpenPage, want: string): Promise<string> {
  await cardRow(o);
  const sel = `#cftRows li[data-address="${TOKEN!.address}"] .tok-state`;
  await o.page.waitForFunction(([s, w]) => document.querySelector(s)?.textContent === w, [sel, want] as const, { timeout: 10_000 }).catch(() => undefined);
  return (await o.page.textContent(sel)) ?? '';
}

/**
 * Register for use in profile `o`: the standard token's row, or "Use another token by its address" for a token of
 * this run (its title then names the short address: the page has not read the token yet).
 */
async function registerForUse(o: OpenPage, profile: string): Promise<Record<string, unknown>> {
  const title = `Register for use: ${TOKEN!.standard ? TOKEN!.name : `${TOKEN!.address.slice(0, 6)}...${TOKEN!.address.slice(-6)}`}`;
  return operation(o, profile, title, async () => {
    const row = await cardRow(o);
    if (TOKEN!.standard) await row.locator(':scope > button.act').click();
    else {
      // On a network without standard tokens the card opens the address field by itself.
      if (!(await o.page.isVisible('#cftAddr'))) await o.page.click('#cftOther');
      await o.page.fill('#cftAddr', TOKEN!.address);
      await o.page.click('#bOther');
    }
  });
}

test('scenario 1: profile A registers for use with a token the page does not deploy, signing one token-key request', { skip }, async () => {
  const network = settings().networkId;
  const symbol = process.env.E2E_CFT_TOKEN?.trim();
  const standard = symbol ? standardTokens(network).find((t) => t.symbol === symbol) : standardTokens(network)[0];
  if (symbol && !standard) throw new Error(`E2E_CFT_TOKEN: ${network} has no standard token ${symbol}`);
  if (standard) TOKEN = { ...standard, standard: true };
  else {
    const started = Date.now();
    const token = relayToken();
    const d = await deployToken({
      hostUrl: host.url, relayUrl: settings().relayUrl, relayToken: token, proofServer: settings().proofServer, networkId: network,
      managedDir: join(required('CFT_DIR'), 'contract', 'managed'),
    }, LOCAL_TOKEN);
    TOKEN = { address: d.address, ...LOCAL_TOKEN, standard: false };
    evidence.deployedByTheTest = { ...d, seconds: Math.round((Date.now() - started) / 100) / 10 };
  }
  evidence.token = TOKEN;
  const stub = new StubWallet(skA);
  const o = await open(stub, 'A');
  assert.equal(await o.page.locator('#bDeploy').count(), 0, 'the page offers no deployment');
  const op = await registerForUse(o, 'A');
  assert.equal(stub.count('personal_sign'), 1, 'one token-key request');
  assert.equal(stub.count('eth_signTypedData_v4'), 0);
  assert.deepEqual([op.balances, op.submits], [1, 1], 'one transaction: register');
  const rec = await records(o.page, stub.address);
  const keys = rec['cft-keys'] as { skHex: string };
  const account = accountIdOf(hexToBytes(keys.skHex));
  const t = rec['cft-token'] as { address: string; name: string; symbol: string; decimals: number; metadataAuthority: string };
  assert.deepEqual([t.address, t.name, t.symbol, t.decimals], [TOKEN.address, TOKEN.name, TOKEN.symbol, TOKEN.decimals], 'read from the ledger');
  assert.notEqual(t.metadataAuthority, account, 'A did not deploy the token');
  assert.deepEqual(await tokenRow(o), { spendable: '0', incoming: '', buttons: ['Send:disabled'] });
  assert.deepEqual(await cardState(o), { button: 'Mint tokens', id: account }, 'registered: Mint tokens and the id to receive');
  A = { o, stub, account };
});

test('scenario 2: A mints 100,000 base units to itself through Mint tokens and claims; the page shows 100,000 spendable', { skip }, async () => {
  assert.ok(A && TOKEN, 'scenario 1 ran first');
  const { o } = A;
  const S = TOKEN.symbol;
  await (await cardRow(o)).locator(':scope > button.act').click();
  await o.page.waitForSelector(`#cftRows li[data-address="${TOKEN.address}"] #fMint`, { state: 'visible' });
  await operation(o, 'A', `Mint ${shown(100_000n)} ${S}`, async () => {
    await o.page.fill('#mintAmt', shown(100_000n));
    await o.page.fill('#mintTo', '');
    await o.page.click('#bMint');
  });
  assert.deepEqual(await tokenRow(o), { spendable: '0', incoming: `+ ${shown(100_000n)} incoming`, buttons: ['Claim:enabled', 'Send:disabled'] });
  await operation(o, 'A', `Claim ${shown(100_000n)} ${S}`, () => clickRow(o, 'Claim'));
  assert.deepEqual(await tokenRow(o), { spendable: shown(100_000n), incoming: '', buttons: ['Send:enabled'] });
  assert.equal(A.stub.count('personal_sign'), 1, 'no further signature');
});

test('scenario 3 and the independent test: A sends 2,500 to B; A reads 97,500 spendable and B 2,500 incoming, in the page and in UmbraDB', { skip }, async () => {
  assert.ok(A && TOKEN, 'scenario 2 ran first');
  const S = TOKEN.symbol;
  const stub = StubWallet.random();
  const o = await open(stub, 'B');
  const op = await registerForUse(o, 'B');
  assert.equal(stub.count('personal_sign'), 1);
  assert.deepEqual([op.balances, op.submits], [1, 1], 'one transaction: register');
  const { button, id: account } = await cardState(o);
  assert.match(account, /^[0-9a-f]{64}$/);
  assert.notEqual(account, A.account);
  assert.equal(button, 'Mint tokens', 'B is offered Mint tokens too');
  B = { o, stub, account };

  await operation(A.o, 'A', `Send ${shown(2_500n)} ${S}`, async () => {
    await clickRow(A!.o, 'Send');
    await A!.o.page.fill('#sendAmt', shown(2_500n));
    await A!.o.page.fill('#sendTo', account);
    await A!.o.page.locator('#fSend button[type="submit"]').click();
  });
  assert.deepEqual(await tokenRow(A.o), { spendable: shown(97_500n), incoming: '', buttons: ['Send:enabled'] });
  const cardA = `spendable ${shown(97_500n)} · incoming ${shown(0n)}`;
  assert.equal(await cardAmounts(A.o, cardA), cardA, 'A in the card');

  await operation(o, 'B', 'Read balances', () => o.page.click('#bRefresh'));
  assert.deepEqual(await tokenRow(o), { spendable: '0', incoming: `+ ${shown(2_500n)} incoming`, buttons: ['Claim:enabled', 'Send:disabled'] });
  const cardB = `spendable ${shown(0n)} · incoming ${shown(2_500n)}`;
  assert.equal(await cardAmounts(o, cardB), cardB, 'B in the card');

  assert.equal(await umbraBalance(A.o, A.stub.address, TOKEN.address), 97_500n);
  assert.equal(await umbraBalance(o, stub.address, TOKEN.address), 2_500n);
  const needles = secretNeedles();
  for (const p of [A.o, o]) assert.equal(hits(needles, await dumpStorage(p.page)), 0, 'no mnemonic or key in the browser storage');
  evidence.independentTest = {
    unit: `base units; the page shows them with ${TOKEN.decimals} decimals`,
    aSpendable: '97500', bIncoming: '2500', umbraA: '97500', umbraB: '2500',
    pageA: shown(97_500n), pageB: shown(2_500n), cardA, cardB,
  };
});

test('scenario 4: a fresh profile with A\'s key finds the same id and amounts, with one signature and no transaction', { skip }, async () => {
  assert.ok(A && TOKEN, 'scenario 3 ran first');
  const stub = new StubWallet(skA);
  const o = await open(stub, 'A2');
  const op = await registerForUse(o, 'A2');
  assert.equal(stub.count('personal_sign'), 1);
  assert.deepEqual([op.balances, op.submits, op.proofRequests], [0, 0, 0], 'already registered: nothing proved or submitted');
  assert.deepEqual(await cardState(o), { button: 'Mint tokens', id: A.account });
  assert.deepEqual(await tokenRow(o), { spendable: shown(97_500n), incoming: '', buttons: ['Send:enabled'] });
  const card = `spendable ${shown(97_500n)} · incoming ${shown(0n)}`;
  assert.equal(await cardAmounts(o, card), card, 'A2 in the card');
  evidence.restoredProfile = { sameAccount: true, spendable: '97500', shown: shown(97_500n), card };
});
