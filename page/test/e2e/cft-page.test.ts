// The confidential-token part of the page in Chromium, proof-free: the token card shows after connect and lists the
// network's standard tokens and an address field, and offers no deployment; Use token stops before any signature when
// the address is wrong or unknown; every registered account sees Mint. The relay, the proof server and the indexer are
// stand-ins that record every request; MetaMask is the EIP-1193 stub.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { standardTokens } from '../../src/cft/standard-tokens.ts';
import { StubWallet } from '../evm-stub.ts';
import { opOutcome, openPage, standIn, startHost, type OpenPage, type RunningHost, type StandIn } from './harness.ts';

const [TOKEN_A, TOKEN_B] = standardTokens('preprod');

let indexer: StandIn;
let host: RunningHost;
before(async () => {
  if (!process.env.CFT_DIR) throw new Error('set CFT_DIR to the UmbraCft build');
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

/** The listed standard tokens: address, the row's text, the address it shows (short form and full value), and its button. */
const listed = (o: OpenPage) =>
  o.page.$$eval('#cftStandard li', (lis) => lis.map((li) => {
    const b = li.querySelector('button.act') as HTMLButtonElement;
    const short = li.querySelector('.short') as HTMLElement;
    return {
      address: (li as HTMLElement).dataset.address,
      text: li.textContent ?? '',
      shown: short.querySelector('code')!.textContent,
      full: short.dataset.full,
      button: `${b.textContent}:${b.disabled ? 'disabled' : 'enabled'}`,
    };
  }));

test('the token card shows after connect with the two standard tokens and the address field, offers no deployment, and asks for no signature', async () => {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    assert.equal(await o.page.isVisible('#cftCard'), false);
    await connect(o);
    assert.equal(await o.page.isVisible('#cftSome'), false, 'no token in use yet');
    assert.equal(await o.page.isVisible('#balances'), false, 'no account and no token: no balances card');
    const rows = await listed(o);
    assert.deepEqual(rows.map((r) => r.address), [TOKEN_A!.address, TOKEN_B!.address], 'exactly the two standard tokens');
    for (const [row, t] of [[rows[0]!, TOKEN_A!], [rows[1]!, TOKEN_B!]] as const) {
      assert.ok(row.text.includes(t.name), t.name);
      assert.ok(row.text.includes(`${t.symbol} · ${t.decimals} decimals`), `${t.symbol} and its decimals`);
      assert.equal(row.shown, `${t.address.slice(0, 6)}...${t.address.slice(-6)}`, 'its contract address, 6...6');
      assert.equal(row.full, t.address, 'the full address in the tooltip and the copy button');
      assert.equal(row.button, 'Use token:enabled');
    }
    assert.ok(rows[0]!.text.includes('6 decimals') && rows[1]!.text.includes('18 decimals'));
    assert.equal(await o.page.isVisible('#cftNoStandard'), false);
    assert.equal(await o.page.isVisible('#cftAddr'), true, 'the address field');
    assert.equal(await o.page.isVisible('#bUseToken'), true);
    // No deployment anywhere: no deploy form or button, and no button or field that mentions one.
    for (const gone of ['#fDeploy', '#bDeploy', '#cftName', '#cftSymbol', '#cftDecimals', '#cftMinter']) {
      assert.equal(await o.page.locator(gone).count(), 0, `${gone} is gone`);
    }
    const controls = await o.page.$$eval('button, input, label', (els) => els.map((e) => `${e.textContent ?? ''} ${(e as HTMLInputElement).placeholder ?? ''}`).join('\n'));
    assert.doesNotMatch(controls, /deploy/i);
    assert.doesNotMatch((await o.page.textContent('#cftCard'))!, /deploy|minter/i);
    assert.equal(stub.count('personal_sign'), 0);
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('on a network with no standard tokens the card says so and keeps the address field', async () => {
  const o = await openPage(host.url, StubWallet.random(), { networkId: 'undeployed' });
  try {
    await connect(o);
    assert.deepEqual(await listed(o), []);
    assert.equal(await o.page.isVisible('#cftNoStandard'), true);
    assert.match((await o.page.textContent('#cftNoStandard'))!, /"undeployed" has no standard tokens: use a token by its contract address/);
    assert.equal(await o.page.isVisible('#cftAddr'), true);
  } finally {
    await o.close();
  }
});

/** Starts Use token with `start` in a fresh page and returns how it ended, with the wallet's signature count. */
async function useOutcome(start: (o: OpenPage) => Promise<void>): Promise<{ error: string; state: string; signatures: number }> {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    await connect(o);
    await start(o);
    const out = await opOutcome(o.page);
    assert.deepEqual(o.consoleErrors, []);
    return { error: out.error, state: out.state, signatures: stub.count('personal_sign') };
  } finally {
    await o.close();
  }
}

test('Use token refuses a malformed address with a message, and an address the indexer does not know before any signature', async () => {
  const typed = (address: string) => async (o: OpenPage) => {
    await o.page.fill('#cftAddr', address);
    await o.page.click('#bUseToken');
  };
  const bad = await useOutcome(typed('0x1234'));
  assert.equal(bad.state, 'stopped');
  assert.match(bad.error, /A token contract address is 64 hex characters\./);
  assert.equal(bad.signatures, 0);
  const unknown = await useOutcome(typed('ab'.repeat(32)));
  assert.equal(unknown.state, 'stopped');
  assert.match(unknown.error, /There is no contract at that address on preprod\. Nothing was signed\./);
  assert.equal(unknown.signatures, 0);
});

test('a standard token\'s Use token reads that address from the chain before anything is signed', async () => {
  const before = indexer.seen.length;
  const out = await useOutcome((o) => o.page.locator(`#cftStandard li[data-address="${TOKEN_A!.address}"] button.act`).click());
  assert.equal(out.state, 'stopped', 'the stand-in indexer knows no contract');
  assert.match(out.error, /There is no contract at that address on preprod\. Nothing was signed\./);
  assert.equal(out.signatures, 0);
  assert.ok(indexer.seen.slice(before).some((s) => s.body.includes(TOKEN_A!.address)), 'the indexer was asked for UmbraCFT-A');
});

test('every registered account sees Mint: the token in use is not this account\'s to publish metadata for, and no minter is shown', async () => {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    await connect(o);
    await o.page.evaluate(async ({ db, token }) => {
      const open = indexedDB.open(db);
      const conn = await new Promise<IDBDatabase>((ok, no) => {
        open.onsuccess = () => ok(open.result);
        open.onerror = () => no(open.error);
      });
      const store = conn.transaction('records', 'readwrite').objectStore('records');
      store.put({ network: 'preprod', skHex: '11'.repeat(32), ekHex: '22'.repeat(32) }, 'cft-keys');
      store.put({ ...token, network: 'preprod', metadataAuthority: 'a1f95b89e63eb790217e1b0f553c11261eb9af12d5cee505c20e85ad4f14ba6e' }, 'cft-token');
      store.put({ registered: true, spendable: '0', pending: '0' }, `cft-known:${token.address}`);
      await new Promise((ok) => (store.transaction.oncomplete = ok));
      conn.close();
    }, { db: `umbra-evm:${stub.address.toLowerCase()}`, token: TOKEN_A! });
    await o.page.reload();
    await o.page.waitForSelector('#cftSome', { state: 'visible' });
    await o.page.waitForFunction(() => document.getElementById('connect')!.textContent === 'Connected' && !(document.getElementById('bRefresh') as HTMLButtonElement).disabled);
    assert.equal(await o.page.isVisible('#fMint'), true, 'Mint is shown');
    assert.equal(await o.page.isVisible('#bRegister'), false, 'already registered');
    assert.equal(((await o.page.textContent('#cftTok')) ?? '').trim(), 'UmbraCFT-A · UmbraCFT-A · 6 decimals');
    assert.doesNotMatch((await o.page.textContent('#cftCard'))!, /minter|metadata authority/i);
    assert.deepEqual((await listed(o)).map((r) => r.button), ['In use:disabled', 'Use token:enabled'], 'the other standard token can still be picked');
    assert.equal(await o.page.isVisible('#cftAddr'), true);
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
      store.put({ address: token, network: 'preprod', name: 'Test Dollar', symbol: 'TUSD', decimals: 0, metadataAuthority: '33'.repeat(32) }, 'cft-token');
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
