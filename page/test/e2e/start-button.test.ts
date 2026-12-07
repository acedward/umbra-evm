// The start button in Chromium, proof-free: it reads "Create account" unless this browser holds an account of the
// address the wallet shows the page without a prompt (`eth_accounts`), or, when the wallet shows no address, an account
// of any address on the network; then it reads "Reconnect", the card's title and text follow, and its operation card
// is titled for reconnecting. It follows `accountsChanged` until a connect.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { StubWallet } from '../evm-stub.ts';
import { openPage, opOutcome, standIn, startHost, type RunningHost, type StandIn } from './harness.ts';
import type { Page } from './playwright.ts';

let indexer: StandIn;
let host: RunningHost;
before(async () => {
  // An indexer that knows no contract.
  indexer = await standIn((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"contractAction":null}}'));
  host = await startHost({ PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0` });
});
after(async () => {
  await host.close();
  await indexer.close();
});

/** A wallet whose account the test switches, which records each method asked and can hold `eth_requestAccounts`. */
class SwitchingWallet {
  readonly methods: string[] = [];
  private release: (() => void) | undefined;
  private held: Promise<void> | undefined;
  constructor(public current: StubWallet) {}
  holdConnect(): void {
    this.held = new Promise((r) => (this.release = r));
  }
  releaseConnect(): void {
    this.release?.();
    this.held = undefined;
  }
  async answer(method: string, params: string): Promise<string> {
    this.methods.push(method);
    if (method === 'eth_requestAccounts' && this.held) await this.held;
    return this.current.answer(method, params);
  }
}

/** Account records for `evm` as a connect reads them; the device record is one no device can be made from. */
function storeAccount(evm: string): string {
  return `(async () => {
    const req = indexedDB.open('umbra-evm:${evm.toLowerCase()}', 1);
    req.onupgradeneeded = () => { for (const s of ['private-states', 'signing-keys', 'records']) req.result.createObjectStore(s); };
    const db = await new Promise((ok, no) => { req.onsuccess = () => ok(req.result); req.onerror = () => no(req.error); });
    const tx = db.transaction('records', 'readwrite');
    tx.objectStore('records').put({ address: '${'ab'.repeat(32)}', network: 'preprod', inboxReadable: true }, 'account');
    tx.objectStore('records').put({ unreadable: true }, 'device');
    tx.objectStore('records').put({ publicKeyHex: '00', secretKeyHex: '00' }, 'enc');
    await new Promise((ok) => (tx.oncomplete = ok));
    db.close();
  })()`;
}

const label = (page: Page) => page.textContent('#create');

test('"Create account" on a fresh profile; "Reconnect" from eth_accounts alone when this browser holds the account; "Create account" again for another address', async () => {
  const a = StubWallet.random();
  const wallet = new SwitchingWallet(a);
  const o = await openPage(host.url, wallet as unknown as StubWallet);
  try {
    // A fresh profile, a wallet that has not allowed the page: one eth_accounts, no account known.
    await o.page.waitForFunction(() => document.body.dataset.ready === 'true');
    await o.page.waitForTimeout(500);
    assert.equal(await label(o.page), 'Create account');
    assert.deepEqual(wallet.methods, ['eth_accounts']);

    // An account of A in this browser, and A allowed the page: after a reload the button reads "Reconnect" once
    // eth_accounts has answered, before the page's own connect asks anything else.
    await o.page.evaluate(storeAccount(a.address));
    a.connected = true;
    const answered = a.calls.length;
    wallet.holdConnect();
    await o.page.reload();
    await o.page.waitForFunction(() => document.getElementById('create')!.textContent === 'Reconnect', undefined, { timeout: 120_000 });
    assert.deepEqual(a.calls.slice(answered).map((c) => c.method), ['eth_accounts'], 'the wallet has answered eth_accounts only');
    // Then the page's own connect of an allowed wallet (no prompt), held here until now.
    for (let i = 0; i < 100 && !wallet.methods.includes('eth_requestAccounts'); i++) await o.page.waitForTimeout(50);
    wallet.releaseConnect();
    // The page's connect cannot restore this account (its device record is unreadable): the start card stays.
    await o.page.waitForFunction(() => !document.getElementById('startErr')!.hidden, undefined, { timeout: 60_000 });
    assert.equal(await o.page.isVisible('#start'), true);
    assert.equal(await label(o.page), 'Reconnect');

    // The button's operation card is titled for reconnecting.
    await o.page.click('#create');
    await o.page.waitForFunction(() => document.getElementById('opTitle')!.textContent !== '');
    assert.equal(await o.page.textContent('#opTitle'), 'Reconnecting to your Midnight account');
    assert.equal((await opOutcome(o.page)).state, 'stopped');
    assert.equal(a.count('personal_sign'), 0, 'no signature');

    // MetaMask switches to B, which has no account here: the button follows, with one more eth_accounts.
    const b = StubWallet.random();
    b.connected = true;
    wallet.current = b;
    wallet.methods.length = 0;
    await o.page.evaluate(() => (window as unknown as { __evmEmit(e: string, p: unknown): void }).__evmEmit('accountsChanged', []));
    await o.page.waitForFunction(() => document.getElementById('create')!.textContent === 'Create account');
    assert.deepEqual(wallet.methods, ['eth_accounts']);
  } finally {
    await o.close();
  }
});

test('when the wallet shares no address (locked): "Reconnect" if this browser holds an account of any address on the network, else "Create account"; a shared address without records reads "Create account"', async () => {
  const a = StubWallet.random();
  const wallet = new SwitchingWallet(a);
  const o = await openPage(host.url, wallet as unknown as StubWallet);
  const card = async () => ({ button: await label(o.page), title: await o.page.textContent('#startTitle'), text: await o.page.textContent('#startText') });
  const create = { button: 'Create account', title: 'Create your Midnight account', text: 'Create a Midnight Account with your EVM wallet. Free, no fees.' };
  try {
    // No address shared and no account stored.
    await o.page.waitForFunction(() => document.body.dataset.ready === 'true');
    await o.page.waitForTimeout(500);
    assert.deepEqual(await card(), create);
    assert.deepEqual(wallet.methods, ['eth_accounts']);

    // A's account stored; after a reload the wallet still shares no address (eth_accounts answers []).
    await o.page.evaluate(storeAccount(a.address));
    wallet.methods.length = 0;
    await o.page.reload();
    await o.page.waitForFunction(() => document.getElementById('create')!.textContent === 'Reconnect');
    assert.deepEqual(await card(), {
      button: 'Reconnect',
      title: 'Reconnect to your Midnight account',
      text: 'This browser holds your Midnight account. Reconnect with the EVM wallet that controls it: no signature, no fees.',
    });
    assert.deepEqual(wallet.methods, ['eth_accounts'], 'the wallet was asked nothing else');
    assert.equal(a.count('personal_sign'), 0);

    // The wallet shares B, which has no account here: B's records decide, not A's.
    const b = StubWallet.random();
    b.connected = true;
    wallet.current = b;
    await o.page.evaluate(() => (window as unknown as { __evmEmit(e: string, p: unknown): void }).__evmEmit('accountsChanged', []));
    await o.page.waitForFunction(() => document.getElementById('create')!.textContent === 'Create account');
    assert.deepEqual(await card(), create);
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('after a connect, the button follows the connected address', async () => {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    await o.page.click('#connect');
    await o.page.waitForSelector('#cftCard', { state: 'visible' });
    assert.equal(await label(o.page), 'Create account');
    assert.equal(stub.count('personal_sign'), 0);
  } finally {
    await o.close();
  }
});
