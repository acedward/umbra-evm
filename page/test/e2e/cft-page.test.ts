// The confidential-token part of the page in Chromium, proof-free: the token card shows after connect, and Deploy
// token or Use token stops before anything is proved or submitted when the signer, the proof server or the address is
// not right. The token-key request gives one account per key. The relay, the proof server and the indexer are
// stand-ins that record every request; MetaMask is the EIP-1193 stub.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { accountIdOf } from '../../src/cft/keys.ts';
import { proofServerCommand } from '../../src/settings.ts';
import { hexToBytes } from '../../vendor/passport/src/wallet/hex.js';
import { SoftwareEvmWallet } from '../../vendor/passport/src/wallet/signer-evm-k256.js';
import { StubWallet } from '../evm-stub.ts';
import {
  closedPort,
  opOutcome,
  openPage,
  proofServerStandIn,
  records,
  relayStandIn,
  standIn,
  startHost,
  type OpenPage,
  type RunningHost,
  type StandIn,
} from './harness.ts';

let indexer: StandIn;
let host: RunningHost;
before(async () => {
  if (!process.env.CFT_DIR) throw new Error('set CFT_DIR to the CftToken build');
  // An indexer that knows no contract.
  indexer = await standIn((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"contractAction":null}}'));
  host = await startHost({ PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0`, PAGE_HOST_BLOCKFROST_PROJECT_ID: 'standinBlockfrostKeyForCftTests01' });
});
after(async () => {
  await host.close();
  await indexer.close();
});

async function connect(o: OpenPage): Promise<void> {
  await o.page.click('#connect');
  await o.page.waitForSelector('#cftCard', { state: 'visible' });
}

async function deploy(o: OpenPage, name = 'Test Dollar', symbol = 'TUSD', decimals = '0'): Promise<void> {
  await o.page.fill('#cftName', name);
  await o.page.fill('#cftSymbol', symbol);
  await o.page.fill('#cftDecimals', decimals);
  await o.page.click('#bDeploy');
}

test('the token card is hidden until the wallet connects; connecting asks for no signature; bad fields are refused at once', async () => {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    assert.equal(await o.page.isVisible('#cftCard'), false);
    await connect(o);
    assert.equal(await o.page.isVisible('#cftNone'), true);
    assert.equal(await o.page.isVisible('#cftSome'), false);
    assert.equal(await o.page.isVisible('#balances'), false, 'no account and no token: no balances card');
    const text = (await o.page.textContent('#cftCard'))!;
    for (const words of ['Confidential token', 'Deploy token', 'Use token']) assert.ok(text.includes(words), words);
    assert.equal(stub.count('personal_sign'), 0);
    await deploy(o, 'Test Dollar', 'T');
    await o.page.waitForSelector('#cftErr', { state: 'visible' });
    assert.match((await o.page.textContent('#cftErr'))!, /symbol/i);
    await deploy(o, 'Test Dollar', 'TUSD', '19');
    await o.page.waitForFunction(() => /Decimals/.test(document.getElementById('cftErr')!.textContent ?? ''));
    assert.equal(await o.page.isVisible('#op'), false, 'no operation started');
    assert.equal(stub.count('personal_sign'), 0);
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('a token-key signature from another address is refused before any proof; nothing is stored or submitted', async () => {
  const relay = await relayStandIn();
  const prover = await proofServerStandIn();
  const stub = StubWallet.random('other-personal');
  const o = await openPage(host.url, stub, { relayUrl: relay.url, proofServer: prover.url });
  try {
    await connect(o);
    await deploy(o);
    const out = await opOutcome(o.page);
    assert.equal(out.state, 'stopped');
    assert.match(out.error, /signature came from another address than your connected one.*Nothing was proved or submitted\./);
    assert.equal(stub.count('personal_sign'), 1);
    assert.deepEqual(prover.calls(), ['GET /version']);
    assert.deepEqual(relay.calls(), ['GET /status']);
    assert.equal((await records(o.page, stub.address))['cft-keys'], undefined);
  } finally {
    await o.close();
    await relay.close();
    await prover.close();
  }
});

test('with a proof server that does not answer, Deploy token shows the docker line and signs and submits nothing', async () => {
  const relay = await relayStandIn();
  const port = await closedPort();
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub, { relayUrl: relay.url, proofServer: `http://127.0.0.1:${port}` });
  try {
    await connect(o);
    await deploy(o);
    const out = await opOutcome(o.page);
    assert.equal(out.state, 'stopped');
    assert.match(out.error, new RegExp(`Your proof server does not answer at http://127\\.0\\.0\\.1:${port}\\. Start it with Docker`));
    assert.equal(out.docker, proofServerCommand(`http://127.0.0.1:${port}`));
    assert.equal(stub.count('personal_sign'), 0);
    assert.deepEqual(relay.calls(), ['GET /status']);
  } finally {
    await o.close();
    await relay.close();
  }
});

test('Use token with an address the indexer does not know is refused before any signature', async () => {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    await connect(o);
    await o.page.fill('#cftAddr', 'ab'.repeat(32));
    await o.page.click('#bUseToken');
    const out = await opOutcome(o.page);
    assert.equal(out.state, 'stopped');
    assert.match(out.error, /There is no contract at that address on preprod\. Nothing was signed\./);
    assert.equal(stub.count('personal_sign'), 0);
  } finally {
    await o.close();
  }
});

/**
 * The token row after an operation ends, for an address whose records hold a registered token account with the given
 * spendable amount: the page restores it on connect (an operation) without a request. Returns the row's buttons as
 * `name:enabled|disabled`.
 */
async function rowAfterConnect(spendable: string): Promise<string[]> {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    await connect(o);
    const token = 'ab'.repeat(32);
    await o.page.evaluate(async ({ db, token, spendable }) => {
      const open = indexedDB.open(db);
      const conn = await new Promise<IDBDatabase>((ok, no) => {
        open.onsuccess = () => ok(open.result);
        open.onerror = () => no(open.error);
      });
      const store = conn.transaction('records', 'readwrite').objectStore('records');
      store.put({ network: 'preprod', skHex: '11'.repeat(32), ekHex: '22'.repeat(32) }, 'cft-keys');
      store.put({ address: token, network: 'preprod', name: 'Test Dollar', symbol: 'TUSD', decimals: 0, minter: '33'.repeat(32) }, 'cft-token');
      store.put({ registered: true, spendable, pending: '0' }, `cft-known:${token}`);
      await new Promise((ok) => (store.transaction.oncomplete = ok));
      conn.close();
    }, { db: `umbra-evm:${stub.address.toLowerCase()}`, token, spendable });
    await o.page.reload();
    await o.page.waitForSelector('#rows tr.cft');
    // The operation has ended once Refresh can be pressed again.
    await o.page.waitForFunction(() => document.getElementById('connect')!.textContent === 'Connected' && !(document.getElementById('bRefresh') as HTMLButtonElement).disabled);
    const buttons = await o.page.$$eval('#rows tr.cft td.do button', (bs) => bs.map((b) => `${b.textContent}:${(b as HTMLButtonElement).disabled ? 'disabled' : 'enabled'}`));
    assert.deepEqual(o.consoleErrors, []);
    return buttons;
  } finally {
    await o.close();
  }
}

test('Send stays disabled after an operation while the token account has nothing to send, and is enabled with an amount', async () => {
  assert.deepEqual(await rowAfterConnect('0'), ['Send:disabled']);
  assert.deepEqual(await rowAfterConnect('5'), ['Send:enabled']);
});

/** The account id the token-key request gave in a fresh profile: Deploy token stops at the stand-in indexer after it. */
async function accountIdIn(sk: bigint): Promise<string> {
  const relay = await relayStandIn();
  const prover = await proofServerStandIn();
  const stub = new StubWallet(sk);
  const o = await openPage(host.url, stub, { relayUrl: relay.url, proofServer: prover.url });
  try {
    await connect(o);
    await deploy(o);
    const out = await opOutcome(o.page);
    assert.equal(out.state, 'stopped', 'the stand-ins prove and balance nothing');
    assert.equal(stub.count('personal_sign'), 1);
    // The stand-in indexer has no block, so the deployment stops when it reads the chain, after the signature.
    assert.match(out.error, /indexer returned no latest block/);
    assert.ok(!relay.calls().includes('POST /submit'), 'nothing submitted');
    const keys = (await records(o.page, stub.address))['cft-keys'] as { network: string; skHex: string } | undefined;
    assert.ok(keys, 'the token keys are kept');
    assert.equal(keys.network, 'preprod');
    return accountIdOf(hexToBytes(keys.skHex));
  } finally {
    await o.close();
    await relay.close();
    await prover.close();
  }
}

test('the token-key request: one key gives one account id in two fresh profiles; another key gives another', async () => {
  const skA = SoftwareEvmWallet.generate().sk;
  const first = await accountIdIn(skA);
  const second = await accountIdIn(skA);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(second, first);
  const other = await accountIdIn(SoftwareEvmWallet.generate().sk);
  assert.notEqual(other, first);
});
