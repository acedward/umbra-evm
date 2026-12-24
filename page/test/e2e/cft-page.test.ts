// The confidential-token card in Chromium, proof-free. It is closed on every load. Opened, it lists one row per token
// (the network's standard tokens, and the token in use when it is not one): the name once, the short address with
// Copy, the account's state, and one button, "Register for use" or, once registered, "Mint tokens". "Use another token
// by its address" opens the address field. Register for use stops before any signature when the address is wrong or
// unknown; while an operation runs, its row shows the current step and a disabled button says why. The balances table
// has one row per token the account is registered for; Claim and Send on a token not in use switch to it first. The
// relay, the proof server, the indexer and UmbraDB are stand-ins that record every request; MetaMask is the EIP-1193
// stub.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { accountIdOf } from '../../src/cft/keys.ts';
import { standardTokens } from '../../src/cft/standard-tokens.ts';
import { BUSY_WHY } from '../../src/ui.ts';
import { hexToBytes } from '../../vendor/passport/src/wallet/hex.js';
import { StubWallet } from '../evm-stub.ts';
import { opOutcome, openPage, records, standIn, startHost, umbraStandIn, type OpenPage, type RunningHost, type StandIn } from './harness.ts';

const [TOKEN_A, TOKEN_C] = standardTokens('preprod');
/** The UmbraDB stand-in answers a request about UmbraCFT-C after this long, so an operation on it can be watched. */
const SLOW_MS = 2500;

let indexer: StandIn;
let umbra: StandIn;
let host: RunningHost;
before(async () => {
  if (!process.env.CFT_DIR) throw new Error('set CFT_DIR to the UmbraCft build');
  // An indexer and an UmbraDB that know no contract; UmbraDB answers about UmbraCFT-C late.
  indexer = await standIn((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"contractAction":null}}'));
  umbra = await umbraStandIn((req, res) => {
    if (!req.path.includes(TOKEN_C!.address)) return false;
    setTimeout(() => res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'contract-not-found', message: 'no deploy' } })), SLOW_MS);
    return true;
  });
  host = await startHost({ PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0`, PAGE_HOST_BLOCKFROST_PROJECT_ID: 'standinBlockfrostKeyForCftTests01', PAGE_HOST_UMBRADB_URL: umbra.url });
});
after(async () => {
  await host.close();
  await indexer.close();
  await umbra.close();
});

async function connect(o: OpenPage): Promise<void> {
  await o.page.click('#connect');
  await o.page.waitForSelector('#cftCard', { state: 'visible' });
}

const isOpen = (o: OpenPage) => o.page.$eval('#cftBox', (d) => (d as HTMLDetailsElement).open);

async function openCard(o: OpenPage): Promise<void> {
  if (!(await isOpen(o))) await o.page.click('#cftHead');
  await o.page.waitForSelector('#cftRows', { state: 'attached' });
}

/** The card's rows as shown: address, name line, short and full address, state, his id, step, and every non-copy button. */
const listed = (o: OpenPage) =>
  o.page.$$eval('#cftRows li', (lis) => lis.map((li) => {
    const short = li.querySelector(':scope > .short') as HTMLElement;
    const id = li.querySelector('.tok-id') as HTMLElement | null;
    const step = li.querySelector('.tok-step') as HTMLElement;
    return {
      address: (li as HTMLElement).dataset.address,
      name: (li.querySelector('.tok-name')!.textContent ?? '').trim(),
      text: li.textContent ?? '',
      shown: short.querySelector('code')!.textContent,
      full: short.dataset.full,
      state: li.querySelector('.tok-state')!.textContent,
      id: id ? { text: id.textContent, full: (id.querySelector('.short') as HTMLElement).dataset.full } : undefined,
      step: step.hidden ? '' : step.textContent,
      buttons: Array.from(li.querySelectorAll('button:not(.copy)')).map((b) => `${b.textContent}:${(b as HTMLButtonElement).disabled ? 'disabled' : 'enabled'}`),
    };
  }));

/** Every non-copy button of the card, as its text. */
const cardButtons = (o: OpenPage) => o.page.$$eval('#cftCard button:not(.copy)', (bs) => bs.map((b) => b.textContent ?? ''));

test('the card is closed after connect and after a reload; opened on preprod it lists the two standard tokens, each with one "Register for use", and asks for no signature', async () => {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    assert.equal(await o.page.isVisible('#cftCard'), false);
    await connect(o);
    assert.equal(await isOpen(o), false, 'closed by default');
    assert.equal(await o.page.isVisible('#cftRows'), false);
    assert.equal((await o.page.textContent('#cftSummary'))!.trim(), 'no token in use');
    assert.equal(await o.page.isVisible('#balances'), false, 'no account and no token: no balances card');
    await openCard(o);
    assert.equal((await o.page.textContent('#cftBox > p.hint'))!.trim(),
      'Get test tokens to try: press Register for use on a token, then Mint tokens. Claim and Send are in your account\'s table. Amounts are encrypted on chain; only your keys read yours.');
    const rows = await listed(o);
    assert.deepEqual(rows.map((r) => r.address), [TOKEN_A!.address, TOKEN_C!.address], 'exactly the two standard tokens');
    assert.deepEqual([TOKEN_A!.decimals, TOKEN_C!.decimals], [6, 0]);
    for (const [row, t] of [[rows[0]!, TOKEN_A!], [rows[1]!, TOKEN_C!]] as const) {
      assert.equal(row.text.split(t.name).length - 1, 1, `${t.name} once (its symbol is its name)`);
      assert.equal(row.name, `${t.name}${t.decimals} decimals`);
      assert.equal(row.shown, `${t.address.slice(0, 6)}...${t.address.slice(-6)}`, 'its contract address, 6...6');
      assert.equal(row.full, t.address, 'the full address in the tooltip and the copy button');
      assert.equal(row.state, 'not registered');
      assert.deepEqual(row.buttons, ['Register for use:enabled'], 'one button');
      assert.equal(row.id, undefined, 'no id to receive before registering');
      assert.equal(row.step, '');
    }
    // No detail block and none of the old buttons.
    for (const gone of ['#cftSome', '#cftTok', '#cftAcct', '#bRegister', '#bUseToken', '#cftStandard', '#fMint']) {
      assert.equal(await o.page.locator(gone).count(), 0, `${gone} is gone`);
    }
    assert.deepEqual((await cardButtons(o)).filter((b) => /^(Use token|In use|Register|Mint)$/.test(b)), []);
    // "Use another token by its address" opens the address field with its own Register for use.
    assert.equal(await o.page.isVisible('#cftAddr'), false);
    await o.page.click('#cftOther');
    assert.equal(await o.page.isVisible('#cftAddr'), true, 'the address field');
    assert.equal((await o.page.textContent('#bOther'))!.trim(), 'Register for use');
    assert.equal(await o.page.getAttribute('#cftOther', 'aria-expanded'), 'true');
    // No deployment anywhere: no deploy form or button, and no button or field that mentions one.
    for (const gone of ['#fDeploy', '#bDeploy', '#cftName', '#cftSymbol', '#cftDecimals', '#cftMinter']) {
      assert.equal(await o.page.locator(gone).count(), 0, `${gone} is gone`);
    }
    const controls = await o.page.$$eval('button, input, label', (els) => els.map((e) => `${e.textContent ?? ''} ${(e as HTMLInputElement).placeholder ?? ''}`).join('\n'));
    assert.doesNotMatch(controls, /deploy/i);
    assert.doesNotMatch((await o.page.textContent('#cftCard'))!, /deploy|minter/i);

    // A reload closes it again.
    await o.page.reload();
    await o.page.waitForSelector('body[data-ready="true"]');
    await o.page.waitForSelector('#cftCard', { state: 'visible' });
    assert.equal(await isOpen(o), false, 'closed after a reload');
    assert.equal(stub.count('personal_sign'), 0);
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('on a network with no standard tokens the card says so and shows the address field', async () => {
  const o = await openPage(host.url, StubWallet.random(), { networkId: 'undeployed' });
  try {
    await connect(o);
    await openCard(o);
    assert.deepEqual(await listed(o), []);
    assert.equal(await o.page.isVisible('#cftNoStandard'), true);
    assert.match((await o.page.textContent('#cftNoStandard'))!, /"undeployed" has no standard tokens: use a token by its contract address/);
    assert.equal(await o.page.isVisible('#cftAddr'), true);
  } finally {
    await o.close();
  }
});

/** Starts an operation with `start` in a fresh, connected page with the card open; returns how it ended. */
async function outcome(start: (o: OpenPage) => Promise<void>): Promise<{ title: string; error: string; state: string; signatures: number; otherStep: string }> {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    await connect(o);
    await openCard(o);
    await start(o);
    const out = await opOutcome(o.page);
    assert.deepEqual(o.consoleErrors, []);
    return {
      title: (await o.page.textContent('#opTitle')) ?? '',
      error: out.error,
      state: out.state,
      signatures: stub.count('personal_sign'),
      otherStep: await o.page.$eval('#cftBox > .tok-step', (e) => ((e as HTMLElement).hidden ? '' : e.textContent ?? '')),
    };
  } finally {
    await o.close();
  }
}

test('Register for use by address refuses a malformed address, and an address UmbraDB knows no deploy of before any signature', async () => {
  const typed = (address: string) => async (o: OpenPage) => {
    await o.page.click('#cftOther');
    await o.page.fill('#cftAddr', address);
    await o.page.click('#bOther');
  };
  const bad = await outcome(typed('0x1234'));
  assert.equal(bad.state, 'stopped');
  assert.equal(bad.title, 'Register for use: 0x1234');
  assert.match(bad.error, /A token contract address is 64 hex characters\./);
  assert.equal(bad.otherStep, 'Stopped: A token contract address is 64 hex characters.', 'shown under the address field');
  assert.equal(bad.signatures, 0);
  const unknown = await outcome(typed('ab'.repeat(32)));
  assert.equal(unknown.state, 'stopped');
  assert.equal(unknown.title, 'Register for use: ababab...ababab');
  assert.match(unknown.error, /There is no contract at that address on preprod\. Nothing was signed\./);
  assert.equal(unknown.signatures, 0);
});

test('a standard token\'s Register for use reads that address from the chain before anything is signed', async () => {
  const before = umbra.seen.length;
  const out = await outcome((o) => o.page.locator(`#cftRows li[data-address="${TOKEN_A!.address}"] button.act`).click());
  assert.equal(out.title, 'Register for use: UmbraCFT-A');
  assert.equal(out.state, 'stopped', 'the stand-in UmbraDB knows no contract');
  assert.match(out.error, /There is no contract at that address on preprod\. Nothing was signed\./);
  assert.equal(out.signatures, 0);
  assert.ok(umbra.seen.slice(before).some((s) => s.path === `/contracts/deploy?address=0x${TOKEN_A!.address}`), 'UmbraDB was asked for UmbraCFT-A');
});

test('while an operation runs its row shows the current step, and each disabled button says why', async () => {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    await connect(o);
    await openCard(o);
    await o.page.locator(`#cftRows li[data-address="${TOKEN_C!.address}"] button.act`).click();
    // UmbraDB answers about UmbraCFT-C late: the operation waits on its first step.
    await o.page.waitForFunction((b) => document.querySelector(`#cftRows li[data-address="${b}"] .tok-step`)?.textContent === 'Read the token · reading', TOKEN_C!.address);
    const during = await listed(o);
    assert.equal(during[1]!.step, 'Read the token · reading', 'on its own row');
    assert.equal(during[0]!.step, '', 'not on the other row');
    assert.equal((await o.page.textContent('#cftSummary'))!.trim(), 'Read the token · reading', 'and in the card\'s summary');
    assert.deepEqual(during.map((r) => r.buttons), [['Register for use:disabled'], ['Register for use:disabled']]);
    const titles = await o.page.$$eval('#cftCard button:not(.copy)', (bs) => bs.map((b) => `${b.textContent}|${(b as HTMLButtonElement).disabled}|${(b as HTMLButtonElement).title}`));
    for (const t of titles) assert.ok(t.endsWith(`|true|${BUSY_WHY}`), `disabled, saying why: ${t}`);
    // The copy buttons stay usable.
    assert.equal(await o.page.$eval(`#cftRows li[data-address="${TOKEN_C!.address}"] button.copy`, (b) => (b as HTMLButtonElement).disabled), false);

    const out = await opOutcome(o.page);
    assert.equal(out.state, 'stopped');
    const after = await listed(o);
    assert.equal(after[1]!.step, 'Stopped: There is no contract at that address on preprod. Nothing was signed.');
    assert.deepEqual(after.map((r) => r.buttons), [['Register for use:enabled'], ['Register for use:enabled']]);
    assert.deepEqual(await o.page.$$eval('#cftCard button:not(.copy)', (bs) => bs.map((b) => (b as HTMLButtonElement).title)), ['', '', '', ''], 'no reason left once enabled');
    assert.equal(stub.count('personal_sign'), 0);
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

/** Writes token records for the stub's address: the token keys, the token in use, and each token's last read state. */
async function seedRecords(o: OpenPage, stub: StubWallet, token: Record<string, unknown>, known: Record<string, unknown>): Promise<void> {
  await o.page.evaluate(async ({ db, token, known }) => {
    const open = indexedDB.open(db);
    const conn = await new Promise<IDBDatabase>((ok, no) => {
      open.onsuccess = () => ok(open.result);
      open.onerror = () => no(open.error);
    });
    const store = conn.transaction('records', 'readwrite').objectStore('records');
    store.put({ network: 'preprod', skHex: '11'.repeat(32), ekHex: '22'.repeat(32) }, 'cft-keys');
    store.put({ ...token, network: 'preprod' }, 'cft-token');
    for (const [address, k] of Object.entries(known)) store.put(k, `cft-known:${address}`);
    await new Promise((ok) => (store.transaction.oncomplete = ok));
    conn.close();
  }, { db: `umbra-evm:${stub.address.toLowerCase()}`, token, known });
  await o.page.reload();
  await o.page.waitForSelector('#cftCard', { state: 'visible' });
  // The connect on load has ended once Refresh can be pressed.
  await o.page.waitForFunction(() => document.getElementById('connect')!.textContent === 'Connected' && !(document.getElementById('bRefresh') as HTMLButtonElement).disabled);
}

test('a registered token\'s row offers Mint tokens and shows the id to receive; Mint tokens opens the amount field on that row; a token not in use is switched to first', async () => {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    await connect(o);
    await seedRecords(o, stub, { ...TOKEN_A!, metadataAuthority: 'a1f95b89e63eb790217e1b0f553c11261eb9af12d5cee505c20e85ad4f14ba6e' }, {
      [TOKEN_A!.address]: { registered: true, spendable: '97500', pending: '2500' },
      [TOKEN_C!.address]: { registered: true, spendable: '5', pending: '0' },
    });
    assert.equal(await isOpen(o), false);
    assert.equal((await o.page.textContent('#cftSummary'))!.trim(), 'UmbraCFT-A in use · spendable 0.0975 · incoming 0.0025');
    await openCard(o);
    const account = accountIdOf(hexToBytes('11'.repeat(32)));
    const [a, b] = await listed(o);
    assert.equal(a!.name, 'UmbraCFT-A6 decimalsin use');
    assert.equal(a!.state, 'spendable 0.0975 · incoming 0.0025');
    assert.deepEqual(a!.buttons, ['Mint tokens:enabled']);
    assert.deepEqual(a!.id, { text: `Your id to receive UmbraCFT-A: ${account.slice(0, 6)}...${account.slice(-6)}Copy`, full: account });
    assert.equal(b!.state, 'spendable 5 · incoming 0', 'the state last read in this browser');
    assert.deepEqual(b!.buttons, ['Mint tokens:enabled']);
    assert.doesNotMatch((await o.page.textContent('#cftCard'))!, /minter|metadata authority/i);

    // Mint tokens on the token in use: the amount field on its row, and nothing else happens.
    assert.equal(await o.page.locator('#fMint').count(), 0);
    await o.page.locator(`#cftRows li[data-address="${TOKEN_A!.address}"] button.act`).click();
    await o.page.waitForSelector(`#cftRows li[data-address="${TOKEN_A!.address}"] #fMint`, { state: 'visible' });
    assert.equal(await o.page.isVisible('#mintAmt'), true);
    assert.equal(await o.page.isVisible('#mintTo'), true);
    assert.equal(await o.page.isVisible('#op'), false, 'no operation');
    // An amount the token cannot take is refused in the card.
    await o.page.fill('#mintAmt', '0.0000001');
    await o.page.click('#bMint');
    assert.equal((await o.page.textContent('#cftErr'))!.trim(), 'Enter an amount above zero with at most 6 decimals.');
    await o.page.click('#mintCancel');
    await o.page.waitForSelector('#fMint', { state: 'detached' });

    // Mint tokens on UmbraCFT-C (not in use): the page switches to it first, reading it from the chain; the stand-in
    // UmbraDB knows no contract, so it stops there, before any signature.
    await o.page.locator(`#cftRows li[data-address="${TOKEN_C!.address}"] button.act`).click();
    const out = await opOutcome(o.page);
    assert.equal((await o.page.textContent('#opTitle'))!.trim(), 'Switch to UmbraCFT-C');
    assert.equal(out.state, 'stopped');
    assert.match(out.error, /There is no contract at that address on preprod\. Nothing was signed\./);
    assert.equal(stub.count('personal_sign'), 0);
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('UmbraCFT-C has no decimals: the Mint and Send amount fields are numeric, take "100000" and "2500" and refuse "5.5"', async () => {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    await connect(o);
    await seedRecords(o, stub, { ...TOKEN_C!, metadataAuthority: 'a1f95b89e63eb790217e1b0f553c11261eb9af12d5cee505c20e85ad4f14ba6e' }, {
      [TOKEN_C!.address]: { registered: true, spendable: '97500', pending: '2500' },
    });
    assert.equal((await o.page.textContent('#cftSummary'))!.trim(), 'UmbraCFT-C in use · spendable 97500 · incoming 2500', 'whole numbers');
    await o.page.waitForSelector('#rows tr.cft');
    assert.equal(((await o.page.locator('#rows tr.cft td.amt .v').textContent()) ?? '').trim(), '97500');
    const recipient = 'cd'.repeat(32);

    // Send, in the balances table.
    await o.page.locator('#rows tr.cft').getByRole('button', { name: 'Send' }).click();
    await o.page.waitForSelector('#sendCard', { state: 'visible' });
    assert.equal(await o.page.getAttribute('#sendAmt', 'inputmode'), 'numeric');
    await o.page.fill('#sendAmt', '5.5');
    await o.page.fill('#sendTo', recipient);
    await o.page.locator('#fSend button[type="submit"]').click();
    assert.equal((await o.page.textContent('#actErr'))!.trim(), 'Enter a whole amount above zero.');
    assert.equal(await o.page.isVisible('#op'), false, 'no operation');
    await o.page.fill('#sendAmt', '2500');
    await o.page.locator('#fSend button[type="submit"]').click();
    await o.page.waitForFunction(() => document.getElementById('opTitle')?.textContent === 'Send 2500 UmbraCFT-C');
    // The stand-in indexer knows no contract: the send stops there, before anything is proved.
    assert.equal((await opOutcome(o.page)).state, 'stopped');

    // Mint tokens, on the token's row in the card.
    await openCard(o);
    await o.page.locator(`#cftRows li[data-address="${TOKEN_C!.address}"] button.act`).click();
    await o.page.waitForSelector(`#cftRows li[data-address="${TOKEN_C!.address}"] #fMint`, { state: 'visible' });
    assert.equal(await o.page.getAttribute('#mintAmt', 'inputmode'), 'numeric');
    await o.page.fill('#mintAmt', '5.5');
    await o.page.click('#bMint');
    assert.equal((await o.page.textContent('#cftErr'))!.trim(), 'Enter a whole amount above zero.');
    await o.page.fill('#mintAmt', '100000');
    await o.page.click('#bMint');
    await o.page.waitForFunction(() => document.getElementById('opTitle')?.textContent === 'Mint 100000 UmbraCFT-C');
    assert.equal((await opOutcome(o.page)).state, 'stopped');
    assert.equal(stub.count('personal_sign'), 0);
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

/**
 * The token row of the balances table after an operation ends, for an address whose records hold a registered token
 * account with the given spendable amount: the page restores it on connect (an operation) without a request. Returns
 * the row's buttons as `name:enabled` or `name:disabled (why)`, and the card's row for that token.
 */
async function rowAfterConnect(spendable: string): Promise<{ buttons: string[]; card: { name: string; state: string } }> {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    await connect(o);
    const token = 'ab'.repeat(32);
    await seedRecords(o, stub, { address: token, name: 'Test Dollar', symbol: 'TUSD', decimals: 0, metadataAuthority: '33'.repeat(32) }, {
      [token]: { registered: true, spendable, pending: '0' },
    });
    await o.page.waitForSelector('#rows tr.cft');
    const buttons = await o.page.$$eval('#rows tr.cft td.do button', (bs) => bs.map((b) => `${b.textContent}:${(b as HTMLButtonElement).disabled ? `disabled (${(b as HTMLButtonElement).title})` : 'enabled'}`));
    await openCard(o);
    const row = (await listed(o)).find((r) => r.address === token)!;
    assert.deepEqual(o.consoleErrors, []);
    return { buttons, card: { name: row.name, state: row.state! } };
  } finally {
    await o.close();
  }
}

/** The balances table's token rows as shown: address, name, short id, amounts, coins, and each button with its state. */
const tableRows = (o: OpenPage) =>
  o.page.$$eval('#rows tr.cft', (trs) => trs.map((tr) => ({
    address: (tr as HTMLElement).dataset.address,
    name: tr.querySelector('td.tok b')!.textContent,
    id: tr.querySelector('td.tok .short code')!.textContent,
    full: (tr.querySelector('td.tok .short') as HTMLElement).dataset.full,
    amount: tr.querySelector('td.amt .v')!.textContent,
    incoming: tr.querySelector('td.amt small')!.textContent,
    coins: tr.querySelector('td.coins')!.textContent,
    buttons: [...tr.querySelectorAll('td.do button')].map((b) => `${b.textContent}:${(b as HTMLButtonElement).disabled ? `disabled (${(b as HTMLButtonElement).title})` : 'enabled'}`),
  })));

const four = (v: string) => `${v.slice(0, 4)}...${v.slice(-4)}`;
const AUTHORITY = 'a1f95b89e63eb790217e1b0f553c11261eb9af12d5cee505c20e85ad4f14ba6e';

/** The steps of the operation card, as their titles. */
const stepTitles = (o: OpenPage) => o.page.$$eval('#steps li .t', (ts) => ts.map((t) => t.textContent));

test('the balances table has one row per token the account is registered for, in the card\'s order: the token in use as read, another as last read in this browser', async () => {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    await connect(o);
    // UmbraCFT-C in use with nothing; UmbraCFT-A registered, last read with 12 spendable (12,000,000 base units).
    await seedRecords(o, stub, { ...TOKEN_C!, metadataAuthority: AUTHORITY }, {
      [TOKEN_C!.address]: { registered: true, spendable: '0', pending: '0' },
      [TOKEN_A!.address]: { registered: true, spendable: '12000000', pending: '0' },
    });
    const rows = await tableRows(o);
    assert.deepEqual(rows, [
      { address: TOKEN_A!.address, name: 'UmbraCFT-A', id: four(TOKEN_A!.address), full: TOKEN_A!.address, amount: '12', incoming: '', coins: '—', buttons: ['Send:enabled'] },
      { address: TOKEN_C!.address, name: 'UmbraCFT-C', id: four(TOKEN_C!.address), full: TOKEN_C!.address, amount: '0', incoming: '', coins: '—', buttons: ['Send:disabled (Nothing spendable to send.)'] },
    ], 'UmbraCFT-A, then UmbraCFT-C (the card\'s order), each name once, its amount in its own decimals');
    // The card agrees: C in use, A as last read.
    await openCard(o);
    const card = await listed(o);
    assert.deepEqual(card.map((r) => [r.address, r.state]), [[TOKEN_A!.address, 'spendable 12 · incoming 0'], [TOKEN_C!.address, 'spendable 0 · incoming 0']]);
    assert.match(card[1]!.name, /in use$/);
    assert.equal(stub.count('personal_sign'), 0);
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('a token not registered, or never read in this browser, has no row: an account with one token shows one row', async () => {
  for (const known of [{ registered: false }, undefined]) {
    const stub = StubWallet.random();
    const o = await openPage(host.url, stub);
    try {
      await connect(o);
      await seedRecords(o, stub, { ...TOKEN_C!, metadataAuthority: AUTHORITY }, {
        [TOKEN_C!.address]: { registered: true, spendable: '7', pending: '0' },
        ...(known ? { [TOKEN_A!.address]: known } : {}),
      });
      assert.deepEqual((await tableRows(o)).map((r) => [r.name, r.amount]), [['UmbraCFT-C', '7']], `UmbraCFT-A ${known ? 'not registered' : 'never read'}: no row`);
      assert.deepEqual(o.consoleErrors, []);
    } finally {
      await o.close();
    }
  }
});

test('on the row of a token not in use, Claim and Send switch to that token first, in the same operation and with no signature', async () => {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    await connect(o);
    // UmbraCFT-A last read with 12 spendable and 5 incoming; UmbraCFT-C in use.
    await seedRecords(o, stub, { ...TOKEN_C!, metadataAuthority: AUTHORITY }, {
      [TOKEN_C!.address]: { registered: true, spendable: '0', pending: '0' },
      [TOKEN_A!.address]: { registered: true, spendable: '12000000', pending: '5000000' },
    });
    const [a] = await tableRows(o);
    assert.deepEqual([a!.name, a!.amount, a!.incoming, a!.buttons], ['UmbraCFT-A', '12', '+ 5 incoming', ['Claim:enabled', 'Send:enabled']], 'incoming above 0: Claim');
    const rowA = o.page.locator(`#rows tr.cft[data-address="${TOKEN_A!.address}"]`);

    // Send: the switch to UmbraCFT-A (the steps Mint tokens shows), then its Send card. The stand-in UmbraDB knows no
    // contract, so the switch stops at its first step: nothing is signed, UmbraCFT-C stays in use, no Send card opens.
    await rowA.getByRole('button', { name: 'Send' }).click();
    const sent = await opOutcome(o.page);
    assert.equal((await o.page.textContent('#opTitle'))!.trim(), 'Switch to UmbraCFT-A');
    assert.deepEqual(await stepTitles(o), ['Read the token', 'Sign the token-key request', 'Read balances']);
    assert.equal(sent.state, 'stopped');
    assert.match(sent.error, /There is no contract at that address on preprod\. Nothing was signed\./);
    assert.equal(await o.page.isVisible('#sendCard'), false);
    assert.equal(((await records(o.page, stub.address))['cft-token'] as { address: string }).address, TOKEN_C!.address, 'UmbraCFT-C still in use');
    await openCard(o);
    assert.equal((await listed(o))[0]!.step, 'Stopped: There is no contract at that address on preprod. Nothing was signed.', 'on UmbraCFT-A\'s row in the card');

    // Claim: the switch, a read of the amounts from the chain, then the claim (sweep).
    await rowA.getByRole('button', { name: 'Claim' }).click();
    const claimed = await opOutcome(o.page);
    assert.equal((await o.page.textContent('#opTitle'))!.trim(), 'Claim 5 UmbraCFT-A');
    assert.deepEqual(await stepTitles(o), ['Read the token', 'Sign the token-key request', 'Read the amounts', 'Claim the incoming amount', 'Read balances']);
    assert.equal(claimed.state, 'stopped');
    assert.match(claimed.error, /There is no contract at that address on preprod\. Nothing was signed\./);
    // Both rows stay, as last read.
    assert.deepEqual((await tableRows(o)).map((r) => [r.name, r.amount, r.incoming]), [['UmbraCFT-A', '12', '+ 5 incoming'], ['UmbraCFT-C', '0', '']]);
    assert.equal(stub.count('personal_sign'), 0);
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('Send stays disabled, saying why, after an operation while the token account has nothing to send, and is enabled with an amount; a token used by its address gets its own row', async () => {
  const empty = await rowAfterConnect('0');
  assert.deepEqual(empty.buttons, ['Send:disabled (Nothing spendable to send.)']);
  assert.deepEqual(empty.card, { name: 'Test Dollar (TUSD)0 decimalsin use', state: 'spendable 0 · incoming 0' });
  assert.deepEqual((await rowAfterConnect('5')).buttons, ['Send:enabled']);
});
