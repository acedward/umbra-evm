// The balances card and the EVM wallet card in Chromium, proof-free. The table lists the Passport account's rows, then
// one row per confidential token, each with its own buttons. A token cell shows the token's name over its id
// as first 4 "..." last 4; the Coins column shows a shielded token's unspent coins and "—" for a confidential token;
// every other address shows as first 6 "..." last 6, with the full value in its tooltip and a copy button that
// copies the full value. The EVM wallet card shows only when the site has an UmbraDB, as three steps, each its own
// press: Verify UmbraDB (nothing of the user's is sent), Share viewing keys (the only request that carries a key),
// Add to MetaMask (the session's token only); by hand, MetaMask's fields for a custom network and each token. The
// indexer and UmbraDB are stand-ins (UmbraDB behind the page's host, not attested), and MetaMask is the EIP-1193
// stub. The shielded row and
// the Receive addresses are drawn by the page's own ui.ts (bundled here) on the served page, because a Passport
// account needs the chain.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

import { StubWallet } from '../evm-stub.ts';
import { openPage, opOutcome, standIn, startHost, type OpenPage, type RunningHost, type Seen, type StandIn } from './harness.ts';

/** The shape of the owner's row: a shielded token type holding one coin. */
const COLOR = '5ff328a07b4c1d2e3f405162738495a6b7c8d9e0f1a2b3c4d5e6f708192ae652';
const TOKEN = '7f3a0c11d2e3f405162738495a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c59b2c';
const VIEWING_KEY = 'cd'.repeat(32);
const six = (v: string) => `${v.slice(0, 6)}...${v.slice(-6)}`;
const sixHex = (v: string) => `0x${v.slice(2, 8)}...${v.slice(-6)}`;

const UMBRA_TOKEN = `0x${'1a'.repeat(20)}`;
const SESSION = 'standinSession0123456789abcdefghijklmnop';

let indexer: StandIn;
let host: RunningHost;
let umbra: StandIn;
let umbraHost: RunningHost;
before(async () => {
  if (!process.env.CFT_DIR) throw new Error('set CFT_DIR to the UmbraCft build');
  indexer = await standIn((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"contractAction":null}}'));
  host = await startHost({ PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0`, PAGE_HOST_BLOCKFROST_PROJECT_ID: 'standinBlockfrostKeyForCftTests01' });
  umbra = await standIn(fakeUmbra);
  umbraHost = await startHost({
    PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0`, PAGE_HOST_BLOCKFROST_PROJECT_ID: 'standinBlockfrostKeyForCftTests01', PAGE_HOST_UMBRADB_URL: umbra.url,
  });
});
after(async () => {
  await umbraHost.close();
  await umbra.close();
  await host.close();
  await indexer.close();
});

/** A stand-in UmbraDB: one session, opened by any credentials, bound to any address, holding one token. */
function fakeUmbra(req: Seen, res: import('node:http').ServerResponse): void {
  const json = (body: unknown) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  switch (req.path) {
    case '/holdings/sessions/open': return json({ token: SESSION });
    case '/holdings/sessions/close': return json({ closed: true });
    case '/evm-rpc/bind': return json({
      rpcUrl: `http://127.0.0.1:${umbra.port}/evm-rpc/rpc/${SESSION}`, chainId: '0x554d4256', chainName: 'Midnight Preview (UmbraDB)',
      nativeCurrency: { name: 'Dust', symbol: 'DUST', decimals: 18 },
    });
    case '/evm-rpc/tokens': return json({ tokens: [{ address: UMBRA_TOKEN, asset: `oz-cft:0x${TOKEN}`, name: 'Test Dollar', symbol: 'TUSD', decimals: 2 }] });
    default: return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}');
  }
}

/** The page's ui.ts as one script that sets `window.pageUi`. */
async function uiScript(): Promise<string> {
  const out = await build({
    entryPoints: [join(fileURLToPath(new URL('../../src/ui.ts', import.meta.url)))],
    bundle: true, write: false, format: 'iife', globalName: 'pageUi', platform: 'browser', logLevel: 'silent',
  });
  return out.outputFiles[0]!.text;
}

/** Chromium on the page with the clipboard allowed. */
const openWithClipboard = (stub: StubWallet, url = host.url) =>
  openPage(url, stub, {}, (context) => context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url }));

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

test('without an UmbraDB on the site, the EVM wallet card stays hidden', async () => {
  const stub = StubWallet.random();
  const o = await openWithClipboard(stub);
  try {
    await withToken(o, stub);
    assert.equal(await o.page.isVisible('#balances'), true);
    assert.equal(await o.page.isVisible('#evmCard'), false);
  } finally {
    await o.close();
  }
});

/** Each EVM wallet step: done or not, and its button's state and tooltip. */
const evmSteps = (o: OpenPage) => o.page.evaluate(() =>
  ['evmVerify', 'evmShare', 'evmWallet'].map((id) => {
    const li = document.getElementById(id)!;
    const b = li.querySelector('button')!;
    return { title: li.querySelector('b')!.textContent, done: li.dataset.done === 'true', button: b.textContent, disabled: b.disabled, why: b.title };
  }));

/** Presses `id` and waits for its operation to end; returns how it ended. */
async function press(o: OpenPage, id: string) {
  await o.page.click(id);
  return opOutcome(o.page, 30_000);
}

test('the EVM wallet card: Verify, then Share viewing keys (the only request with a key), then Add to MetaMask; the manual fields', async () => {
  const stub = StubWallet.random();
  umbra.seen.length = 0;
  const o = await openWithClipboard(stub, umbraHost.url);
  try {
    await withToken(o, stub);
    await o.page.waitForSelector('#evmCard', { state: 'visible' });
    const VERIFY_FIRST = 'Verify UmbraDB first (step 1): the page sends it no key before you have seen what it runs.';
    assert.deepEqual(await evmSteps(o), [
      { title: 'Check what UmbraDB is running', done: false, button: 'Verify UmbraDB', disabled: false, why: '' },
      { title: 'Let UmbraDB read your balances', done: false, button: 'Share viewing keys', disabled: true, why: VERIFY_FIRST },
      { title: 'Show them in MetaMask', done: false, button: 'Add to MetaMask', disabled: true, why: 'Share your viewing keys first (step 2): UmbraDB has no session for your accounts as they are now.' },
    ]);
    assert.equal(await o.page.getAttribute('#bUmbraCheck', 'title'), VERIFY_FIRST);
    assert.equal(await o.page.isDisabled('#bEndSession'), true);
    assert.match((await o.page.textContent('#shareText'))!, /^Sends the viewing keys of TUSD to this UmbraDB\. They let it read your balances, never spend them\.$/);
    assert.deepEqual(umbra.calls(), [], 'UmbraDB has been sent nothing');

    // 1. This UmbraDB is not attested: the page says so, and sends nothing.
    assert.equal((await press(o, '#bVerify')).state, 'done');
    assert.match((await o.page.textContent('#verifyText'))!, /^This UmbraDB is not attested: this site's server forwards to http:\/\/127\.0\.0\.1:\d+, and nothing proves what software runs there\./);
    assert.deepEqual(umbra.calls(), [], 'verifying sends nothing');
    assert.deepEqual((await evmSteps(o)).map((s) => [s.done, s.disabled]), [[true, false], [false, false], [false, true]]);

    // 2. Share viewing keys: one session, opened with the token's viewing key.
    assert.equal((await press(o, '#bShare')).state, 'done');
    assert.deepEqual(umbra.calls(), ['POST /holdings/sessions/open', 'POST /evm-rpc/bind']);
    const opened = JSON.parse(umbra.seen.find((r) => r.path === '/holdings/sessions/open')!.body) as { credentials: { source: string; credential: { contract: string; key: string } }[] };
    assert.deepEqual(opened.credentials.map((c) => [c.source, c.credential.contract]), [['oz-cft', `0x${TOKEN}`]]);
    const key = opened.credentials[0]!.credential.key;
    assert.equal(await o.page.textContent('#shareText'), 'Shared: UmbraDB reads TUSD for this wallet. Share again after you register another token.');
    assert.deepEqual((await evmSteps(o)).map((s) => [s.done, s.disabled]), [[true, false], [true, false], [false, false]]);

    // 3. Add to MetaMask: the network, then the token; UmbraDB gets the session's token, never a key.
    const sentBefore = umbra.seen.length;
    assert.equal((await press(o, '#bMetaMask')).state, 'done');
    assert.deepEqual(umbra.calls().slice(2), ['POST /evm-rpc/bind', 'POST /evm-rpc/tokens']);
    assert.ok(umbra.seen.slice(sentBefore).every((r) => !r.body.includes(key.slice(2))), 'no request after Share carries the key');
    assert.deepEqual(stub.calls.map((c) => c.method).filter((m) => m.startsWith('wallet_')), ['wallet_addEthereumChain', 'wallet_switchEthereumChain', 'wallet_watchAsset']);
    assert.equal(stub.count('personal_sign'), 0);
    assert.equal((await evmSteps(o))[2]!.done, true);
    assert.match((await o.page.textContent('#netStatus'))!, /^MetaMask has the network and shows your tokens\./);
    // Again: the wallet has this RPC URL, so the network is not added a second time.
    assert.equal((await press(o, '#bMetaMask')).state, 'done');
    assert.deepEqual(stub.calls.map((c) => c.method).filter((m) => m.startsWith('wallet_')).slice(3), ['wallet_switchEthereumChain', 'wallet_watchAsset']);

    // By hand: MetaMask's custom-network fields, with the session's token cut, then the token's fields.
    await o.page.click('#netManual > summary');
    await o.page.waitForSelector('#watchList .watch-token');
    const fields = await o.page.$$eval('#netFields dt', (dts) => dts.map((dt) => [dt.textContent, (dt.nextElementSibling!.querySelector('code')?.textContent ?? dt.nextElementSibling!.textContent ?? '').trim(), dt.nextElementSibling!.textContent]));
    assert.deepEqual(fields.map((f) => f[0]), ['Network name', 'Default RPC URL', 'Chain ID', 'Currency symbol', 'Block explorer URL']);
    assert.equal(fields[0]![1], 'Midnight Preview (UmbraDB)');
    const full = `http://127.0.0.1:${umbra.port}/evm-rpc/rpc/${SESSION}`;
    assert.equal(fields[1]![1], `http://127.0.0.1:${umbra.port}/evm-rpc/rpc/${SESSION.slice(0, 4)}…`, 'the RPC URL with the session cut');
    assert.ok(!fields[1]![2]!.includes(SESSION), 'the full session token is not shown');
    assert.equal(fields[2]![1], String(0x554d4256));
    assert.match(fields[2]![2]!, /\(hex 0x554d4256\)/);
    assert.equal(fields[3]![1], 'DUST');
    assert.equal(fields[4]![1], 'leave empty');
    assert.equal(await copied(o, '#netFields dd:nth-of-type(2)'), full, 'the copy button copies the full URL');
    assert.ok((await o.page.$$eval('#netManual ol.how li', (lis) => lis.length)) >= 3, 'numbered steps');
    const token = await o.page.$eval('#watchList .watch-token', (box) =>
      [...box.querySelectorAll('dt')].map((dt) => [dt.textContent, dt.nextElementSibling!.querySelector('code')!.textContent, (dt.nextElementSibling!.querySelector('.short') as HTMLElement | null)?.dataset.full ?? null]));
    assert.deepEqual(token, [
      ['Token contract address', sixHex(UMBRA_TOKEN), UMBRA_TOKEN],
      ['Token symbol', 'TUSD', null],
      ['Token decimal', '2', null],
    ]);
    assert.equal(await copied(o, '#watchList .watch-token dd:nth-of-type(1)'), UMBRA_TOKEN);

    // After a reload, sharing needs Verify again; the kept session still reaches MetaMask without a key.
    await o.page.reload();
    await o.page.waitForSelector('#evmCard', { state: 'visible' });
    await o.page.waitForFunction(() => (document.getElementById('bShare') as HTMLButtonElement).disabled);
    assert.deepEqual((await evmSteps(o)).map((s) => [s.done, s.disabled]), [[false, false], [true, true], [false, false]]);

    // End the session: UmbraDB closes it, and Add to MetaMask needs a new one.
    assert.equal((await press(o, '#bEndSession')).state, 'done');
    assert.equal(umbra.calls().at(-1), 'POST /holdings/sessions/close');
    assert.deepEqual((await evmSteps(o)).map((s) => [s.done, s.disabled]), [[false, false], [false, true], [false, true]]);
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});
