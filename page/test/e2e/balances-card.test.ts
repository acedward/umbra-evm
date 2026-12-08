// The balances card and the EVM wallet card in Chromium, proof-free. The table lists the Passport account's rows, then
// one row per confidential token, each with its own buttons. A token cell shows the token's name over its id
// as first 4 "..." last 4; the Coins column shows a shielded token's unspent coins and "—" for a confidential token;
// every other address shows as first 6 "..." last 6, with the full value in its tooltip and a copy button that
// copies the full value. The wallet card has four items: the two network ways, with MetaMask's field names for a custom
// network, and the two token ways, with the tokens UmbraDB lists for this wallet. The indexer is a stand-in that
// knows no contract, the mock UmbraDB runs in this process, and MetaMask is the EIP-1193 stub. The shielded row and
// the Receive addresses are drawn by the page's own ui.ts (bundled here) on the served page, because a Passport
// account needs the chain.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

import { startMock, type RunningMock } from '../../../mock-umbradb/src/http.ts';
import { rpcUrlFor } from '../../../mock-umbradb/src/metamask.ts';
import { CHAIN_NAME } from '../../../mock-umbradb/src/network.ts';
import type { PageStore } from '../../src/storage.ts';
import { CFT_KIND, UmbraDb } from '../../src/umbradb.ts';
import { StubWallet } from '../evm-stub.ts';
import { openPage, records, standIn, startHost, type OpenPage, type RunningHost, type StandIn } from './harness.ts';

/** The shape of the owner's row: a shielded token type holding one coin. */
const COLOR = '5ff328a07b4c1d2e3f405162738495a6b7c8d9e0f1a2b3c4d5e6f708192ae652';
const TOKEN = '7f3a0c11d2e3f405162738495a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c59b2c';
const VIEWING_KEY = 'cd'.repeat(32);
const six = (v: string) => `${v.slice(0, 6)}...${v.slice(-6)}`;
const sixHex = (v: string) => `0x${v.slice(2, 8)}...${v.slice(-6)}`;

let indexer: StandIn;
let host: RunningHost;
let mock: RunningMock;
before(async () => {
  if (!process.env.CFT_DIR) throw new Error('set CFT_DIR to the UmbraCft build');
  indexer = await standIn((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"contractAction":null}}'));
  host = await startHost({ PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0`, PAGE_HOST_BLOCKFROST_PROJECT_ID: 'standinBlockfrostKeyForCftTests01' });
  mock = await startMock({ host: '127.0.0.1', port: 0, corsOrigin: '*', log: () => {}, now: Date.now });
});
after(async () => {
  await mock.close();
  await host.close();
  await indexer.close();
});

/** The page's ui.ts as one script that sets `window.pageUi`. */
async function uiScript(): Promise<string> {
  const out = await build({
    entryPoints: [join(fileURLToPath(new URL('../../src/ui.ts', import.meta.url)))],
    bundle: true, write: false, format: 'iife', globalName: 'pageUi', platform: 'browser', logLevel: 'silent',
  });
  return out.outputFiles[0]!.text;
}

/** Chromium on the page with the clipboard allowed. */
const openWithClipboard = (stub: StubWallet, umbraUrl = '') =>
  openPage(host.url, stub, { umbraUrl }, (context) => context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: host.url }));

/** Clicks the copy button inside `selector` and returns what the clipboard then holds. */
async function copied(o: OpenPage, selector: string): Promise<string> {
  await o.page.evaluate(() => navigator.clipboard.writeText(''));
  await o.page.locator(`${selector} button.copy`).first().click();
  await o.page.waitForFunction(async () => (await navigator.clipboard.readText()) !== '');
  return o.page.evaluate(() => navigator.clipboard.readText());
}

/** The short value inside `selector`: what it shows, its tooltip and its full value. */
const shortIn = (o: OpenPage, selector: string) =>
  o.page.$eval(selector, (e) => {
    const s = e.querySelector('.short') as HTMLElement;
    return { shown: s.querySelector('code')!.textContent, title: s.querySelector('code')!.title, full: s.dataset.full };
  });

/** Connects, stores a registered confidential-token account (Test Dollar, 2 decimals) and reloads the page with it. */
async function withToken(o: OpenPage, stub: StubWallet): Promise<void> {
  await o.page.click('#connect');
  await o.page.waitForSelector('#cftCard', { state: 'visible' });
  await o.page.evaluate(async ({ db, token }) => {
    const open = indexedDB.open(db);
    const conn = await new Promise<IDBDatabase>((ok, no) => {
      open.onsuccess = () => ok(open.result);
      open.onerror = () => no(open.error);
    });
    const store = conn.transaction('records', 'readwrite').objectStore('records');
    store.put({ network: 'preprod', skHex: '11'.repeat(32), ekHex: '22'.repeat(32) }, 'cft-keys');
    store.put({ address: token, network: 'preprod', name: 'Test Dollar', symbol: 'TUSD', decimals: 2, metadataAuthority: '33'.repeat(32) }, 'cft-token');
    store.put({ registered: true, spendable: '12345', pending: '0' }, `cft-known:${token}`);
    await new Promise((ok) => (store.transaction.oncomplete = ok));
    conn.close();
  }, { db: `umbra-evm:${stub.address.toLowerCase()}`, token: TOKEN });
  await o.page.reload();
  await o.page.waitForSelector('#rows tr.cft');
  await o.page.waitForFunction(() => document.getElementById('connect')!.textContent === 'Connected' && !(document.getElementById('bRefresh') as HTMLButtonElement).disabled);
}

test('a shielded token row: its symbol over its id 4...4 (the full id in the tooltip), and its unspent coins in Coins', async () => {
  const ui = await uiScript();
  const o = await openWithClipboard(StubWallet.random());
  try {
    await o.page.addScriptTag({ content: ui });
    const row = await o.page.evaluate((colorHex) => {
      const { drawBalances } = (window as unknown as { pageUi: typeof import('../../src/ui.ts') }).pageUi;
      document.getElementById('balances')!.hidden = false;
      const coin = (nonce: string, mtIndex: string | undefined, spent: boolean) => ({ nonceHex: nonce.repeat(32), colorHex, value: '1', mtIndex, spent });
      drawBalances([{ colorHex, balance: BigInt(1), coins: [coin('01', '4', false), coin('02', '3', true)] }], { inboxReadable: true, onSend: () => {}, tokens: [] });
      const tr = document.querySelector('#rows tr')!;
      const tok = tr.querySelector('td.tok')!;
      return {
        head: [...document.querySelectorAll('#balances thead th')].map((th) => th.textContent),
        name: tok.querySelector('b')!.textContent,
        id: tok.querySelector('.short code')!.textContent,
        title: (tok.querySelector('.short code') as HTMLElement).title,
        tokText: tok.textContent,
        idBelowName: tok.querySelector('.short')!.getBoundingClientRect().top >= tok.querySelector('b')!.getBoundingClientRect().bottom - 1,
        coins: tr.querySelector('td.coins')!.textContent,
        cells: tr.querySelectorAll('td').length,
      };
    }, COLOR);
    assert.deepEqual(row.head, ['Token', 'Held in', 'Shielded', 'Balance', 'Coins', ''], 'Coins follows Balance');
    assert.equal(row.cells, 6);
    assert.equal(row.name, 'S5FF328');
    assert.equal(row.id, '5ff3...e652');
    assert.equal(row.title, COLOR, 'the full token id in the tooltip');
    assert.equal(row.idBelowName, true, 'the id is on the line under the name');
    assert.equal(row.coins, '1', 'one unspent coin (the spent one is not counted)');
    assert.ok(!row.tokText!.includes('Shielded') && !row.tokText!.includes(COLOR.slice(0, 8)) && !row.tokText!.includes('coin'), 'no "Shielded" name, longer hash or coin count in the token cell');
    assert.equal(await copied(o, '#rows td.tok'), COLOR, 'the copy button copies the full id');
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('the Passport account\'s rows first, then one row per confidential token, each with its own Claim and Send; only a changed amount flashes', async () => {
  const ui = await uiScript();
  const o = await openWithClipboard(StubWallet.random());
  try {
    await o.page.addScriptTag({ content: ui });
    const [a, c] = ['ab'.repeat(32), 'cd'.repeat(32)];
    const out = await o.page.evaluate(({ colorHex, a, c }) => {
      const { drawBalances } = (window as unknown as { pageUi: typeof import('../../src/ui.ts') }).pageUi;
      document.getElementById('balances')!.hidden = false;
      const pressed: string[] = [];
      const token = (name: string, address: string, amount: string, incoming: string | undefined, canSend: boolean, canClaim: boolean, changed: boolean) => ({
        name, address, amount, incoming, changed, canSend, canClaim,
        onSend: () => pressed.push(`${name} Send`),
        onClaim: () => pressed.push(`${name} Claim`),
      });
      const coin = { nonceHex: '01'.repeat(32), colorHex, value: '3', mtIndex: '4', spent: false };
      drawBalances([{ colorHex, balance: BigInt(3), coins: [coin] }], {
        inboxReadable: true,
        onSend: () => pressed.push('Passport Send'),
        tokens: [token('UmbraCFT-A', a, '12', '+ 5 incoming', true, true, true), token('UmbraCFT-C', c, '0', undefined, false, false, false)],
      });
      const rows = [...document.querySelectorAll('#rows tr')].map((tr) => ({
        held: tr.children[1]!.textContent,
        address: (tr as HTMLElement).dataset.address,
        name: tr.querySelector('td.tok b')!.textContent,
        id: tr.querySelector('td.tok .short code')!.textContent,
        amount: (tr.querySelector('td.amt .v') ?? tr.querySelector('td.amt'))!.textContent,
        incoming: tr.querySelector('td.amt small')?.textContent ?? '',
        coins: tr.querySelector('td.coins')!.textContent,
        flash: tr.querySelector('td.amt')!.classList.contains('flash'),
        buttons: [...tr.querySelectorAll('td.do button')].map((b) => `${b.textContent}:${(b as HTMLButtonElement).disabled ? `disabled (${(b as HTMLButtonElement).title})` : 'enabled'}`),
      }));
      for (const b of document.querySelectorAll<HTMLButtonElement>('#rows td.do button')) if (!b.disabled) b.click();
      drawBalances(undefined, { inboxReadable: true, onSend: () => {}, tokens: [] });
      return { rows, pressed, empty: document.getElementById('rows')!.textContent };
    }, { colorHex: COLOR, a, c });
    assert.deepEqual(out.rows, [
      { held: 'Passport account', address: undefined, name: 'S5FF328', id: '5ff3...e652', amount: '3', incoming: '', coins: '1', flash: false, buttons: ['Send:enabled'] },
      { held: 'Confidential token account', address: a, name: 'UmbraCFT-A', id: 'abab...abab', amount: '12', incoming: '+ 5 incoming', coins: '—', flash: true, buttons: ['Claim:enabled', 'Send:enabled'] },
      { held: 'Confidential token account', address: c, name: 'UmbraCFT-C', id: 'cdcd...cdcd', amount: '0', incoming: '', coins: '—', flash: false, buttons: ['Send:disabled (Nothing spendable to send.)'] },
    ]);
    assert.deepEqual(out.pressed, ['Passport Send', 'UmbraCFT-A Claim', 'UmbraCFT-A Send'], 'each row\'s buttons call that row\'s actions');
    assert.equal(out.empty, 'No token yet: Register for use in the Confidential token card.', 'no account and no token row');
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('Receive: each address 6...6, a Bech32m address keeping its prefix, with the full value in its tooltip and copy button', async () => {
  const ui = await uiScript();
  const o = await openWithClipboard(StubWallet.random());
  try {
    await o.page.addScriptTag({ content: ui });
    const shielded = `mn_shield-addr_preprod1qpzry9${'x8gf2tvdw0s3jn54khce6mua7l'.repeat(4)}mua7lq`;
    const account = '5db030c1f0a6b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071a4f5cb7';
    const shown = await o.page.evaluate(({ shielded, account }) => {
      const { drawReceive } = (window as unknown as { pageUi: typeof import('../../src/ui.ts') }).pageUi;
      document.getElementById('receiveCard')?.removeAttribute('hidden');
      drawReceive([{ color: '#000', title: 'Shielded address', value: shielded, hint: '' }, { color: '#000', title: 'Passport account address', value: account, hint: '' }]);
      return [...document.querySelectorAll('#addrs .addr .short')].map((s) => [s.querySelector('code')!.textContent, (s.querySelector('code') as HTMLElement).title, (s as HTMLElement).dataset.full]);
    }, { shielded, account });
    assert.deepEqual(shown, [['mn_shield-addr_preprod1qpzry9...mua7lq', shielded, shielded], ['5db030...4f5cb7', account, account]]);
    assert.equal(await copied(o, '#addrs .addr:nth-child(1)'), shielded);
  } finally {
    await o.close();
  }
});

test('a confidential token row: its name over its contract address 4...4, Coins "—", and the addresses 6...6 with copy buttons', async () => {
  const stub = StubWallet.random();
  const o = await openWithClipboard(stub);
  try {
    await withToken(o, stub);
    const head = await o.page.$$eval('#balances thead th', (ths) => ths.map((th) => th.textContent));
    assert.deepEqual(head, ['Token', 'Held in', 'Shielded', 'Balance', 'Coins', '']);
    const row = o.page.locator('#rows tr.cft');
    assert.equal(await row.locator('td.tok b').textContent(), 'Test Dollar');
    assert.deepEqual(await shortIn(o, '#rows tr.cft td.tok'), { shown: '7f3a...9b2c', title: TOKEN, full: TOKEN });
    assert.equal(await row.locator('td.coins').textContent(), '—');
    assert.equal(await copied(o, '#rows tr.cft td.tok'), TOKEN);

    // The connected EVM address (header and wallet card), the Passport account (none) and the token card's addresses.
    const evm = (await shortIn(o, '#who')).full!;
    assert.equal(evm.toLowerCase(), stub.address.toLowerCase());
    assert.deepEqual(await shortIn(o, '#who'), { shown: sixHex(evm), title: evm, full: evm });
    assert.deepEqual(await shortIn(o, '#evm'), { shown: sixHex(evm), title: evm, full: evm });
    assert.equal((await o.page.textContent('#acct'))!.trim(), 'none yet');
    await o.page.click('#cftHead');
    const tokenRow = `#cftRows li[data-address="${TOKEN}"]`;
    assert.deepEqual(await shortIn(o, tokenRow), { shown: six(TOKEN), title: TOKEN, full: TOKEN });
    assert.equal(await copied(o, '#who'), evm);
    assert.equal(await copied(o, tokenRow), TOKEN);
    assert.equal(await o.page.locator(`${tokenRow} > .short button.copy`).textContent(), 'Copied');
  } finally {
    await o.close();
  }
});

test('the EVM wallet card: four items in order; Add Network Manually lists MetaMask\'s fields; Watch Tokens Manually lists UmbraDB\'s tokens', async () => {
  const stub = StubWallet.random();
  const o = await openWithClipboard(stub, mock.url);
  try {
    await withToken(o, stub);
    const items = await o.page.$$eval('#evmCard ol.evm-ways > li', (lis) => lis.map((li) => (li.querySelector(':scope > button, :scope > details > summary')!.firstChild!.textContent ?? '').trim()));
    assert.deepEqual(items, ['Add Network Automatically', 'Add Network Manually', 'Watch Tokens Automatically', 'Watch Tokens Manually']);

    // Add Network Manually: MetaMask's "Add a custom network" fields with this page's values.
    await o.page.click('#netManual > summary');
    const apiKey = ((await records(o.page, stub.address)).umbradb as { apiKey: string }).apiKey;
    assert.match(apiKey, /^.{8,}$/);
    const fields = await o.page.$$eval('#netFields dt', (dts) => dts.map((dt) => [dt.textContent, (dt.nextElementSibling!.querySelector('code')?.textContent ?? dt.nextElementSibling!.textContent ?? '').trim(), dt.nextElementSibling!.textContent]));
    assert.deepEqual(fields.map((f) => f[0]), ['Network name', 'Default RPC URL', 'Chain ID', 'Currency symbol', 'Block explorer URL']);
    assert.equal(fields[0]![1], CHAIN_NAME);
    assert.equal(fields[0]![1], 'Mock UmbraDB (Midnight Preprod)');
    const full = rpcUrlFor(mock.url, apiKey);
    const masked = new URL(full);
    masked.searchParams.set('api-key', `${apiKey.slice(0, 4)}...`);
    assert.equal(fields[1]![1], masked.toString(), 'the RPC URL with the key masked');
    assert.ok(!fields[1]![2]!.includes(apiKey), 'the full key is not shown');
    assert.equal(fields[2]![1], '1431126610');
    assert.match(fields[2]![2]!, /\(hex 0x554d4252\)/);
    assert.equal(fields[3]![1], 'UMBRA');
    assert.equal(fields[4]![1], 'leave empty');
    assert.equal(await copied(o, '#netFields dd:nth-of-type(2)'), full, 'the copy button copies the URL with the full key');

    // Watch Tokens Manually: the steps, then each token UmbraDB lists for this wallet.
    await o.page.click('#watchManual > summary');
    assert.ok((await o.page.$$eval('#watchManual ol.how li', (lis) => lis.length)) >= 3, 'numbered steps');
    // The stand-in indexer knows no contract, so the page has read no amount and sent UmbraDB none.
    await o.page.waitForFunction(() => document.getElementById('watchList')!.textContent!.trim() === 'No tokens yet.');
    assert.deepEqual(await umbraList(apiKey, stub.address), []);
    // UmbraDB learns of the token account through this page's API key; the list is read each time it opens.
    const umbra = new UmbraDb(mock.url, memoryStore({ umbradb: { url: mock.url, apiKey, registered: [] } }));
    await umbra.register(CFT_KIND, TOKEN, VIEWING_KEY, stub.address);
    await umbra.postAmounts(CFT_KIND, TOKEN, VIEWING_KEY, [{ tokenType: null, amount: '12345', name: 'Test Dollar', symbol: 'TUSD', decimals: 2 }]);
    await o.page.click('#watchManual > summary');
    await o.page.click('#watchManual > summary');
    await o.page.waitForSelector('#watchList .watch-token');
    const listed = await umbraList(apiKey, stub.address);
    assert.equal(listed.length, 1);
    const token = await o.page.$eval('#watchList .watch-token', (box) =>
      [...box.querySelectorAll('dt')].map((dt) => [dt.textContent, dt.nextElementSibling!.querySelector('code')!.textContent, (dt.nextElementSibling!.querySelector('.short') as HTMLElement | null)?.dataset.full ?? null]));
    assert.deepEqual(token, [
      ['Token contract address', sixHex(listed[0]!.address), listed[0]!.address],
      ['Token symbol', 'TUSD', null],
      ['Token decimal', '2', null],
    ]);
    assert.equal(await copied(o, '#watchList .watch-token dd:nth-of-type(1)'), listed[0]!.address);
    assert.equal(await copied(o, '#watchList .watch-token dd:nth-of-type(2)'), 'TUSD');
    assert.equal(await copied(o, '#watchList .watch-token dd:nth-of-type(3)'), '2');
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

/** The records part of the page's store, in memory, with `initial` in it. */
function memoryStore(initial: Record<string, unknown>): PageStore {
  const records = new Map<string, unknown>(Object.entries(initial));
  return {
    record: async (k: string) => records.get(k),
    setRecord: async (k: string, v: unknown) => void records.set(k, structuredClone(v)),
  } as unknown as PageStore;
}

/** `umbradb_listPrivateTokens` for `evm`, as MetaMask would call it. */
async function umbraList(apiKey: string, evm: string): Promise<{ address: string; symbol: string; decimals: number }[]> {
  const res = await fetch(rpcUrlFor(mock.url, apiKey), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'umbradb_listPrivateTokens', params: [evm] }),
  });
  return ((await res.json()) as { result: { address: string; symbol: string; decimals: number }[] }).result;
}
