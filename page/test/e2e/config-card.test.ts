// The Config card in Chromium, proof-free: it is closed on every load and opens from its title; "Use test values"
// fills the fields from the page host's test values, keeps the relay token, and saves nothing; the UmbraDB indexer
// setting has its default and saving only it does not reload a connected page.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { StubWallet } from '../evm-stub.ts';
import { dumpStorage, openPage, standIn, startHost, type OpenPage, type RunningHost, type StandIn } from './harness.ts';

const TEST_VALUES = {
  PAGE_HOST_TEST_PROOF_SERVER: 'http://127.0.0.1:21001',
  PAGE_HOST_TEST_RELAY: 'http://127.0.0.1:21002',
  PAGE_HOST_TEST_UMBRA: 'http://127.0.0.1:21003',
  PAGE_HOST_TEST_NETWORK: 'undeployed',
};

let indexer: StandIn;
let host: RunningHost;
let testHost: RunningHost;
before(async () => {
  // An indexer that knows no contract.
  indexer = await standIn((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"contractAction":null}}'));
  host = await startHost({ PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0` });
  testHost = await startHost({ PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0`, ...TEST_VALUES });
});
after(async () => {
  await host.close();
  await testHost.close();
  await indexer.close();
});

const isOpen = (o: OpenPage) => o.page.evaluate(() => (document.getElementById('cfgBox') as HTMLDetailsElement).open);
const fields = (o: OpenPage) => o.page.evaluate(() =>
  Object.fromEntries(['cfgProof', 'cfgRelay', 'cfgUmbra', 'cfgNetwork', 'cfgToken', 'cfgIndexer'].map((id) => [id, (document.getElementById(id) as HTMLInputElement).value])));
const storedSettings = async (o: OpenPage) => (JSON.parse(await dumpStorage(o.page)) as { local: Record<string, string> }).local['umbra-evm:settings'];
/** Waits until the page knows whether its host offers test values: `offered` or `none`. */
const testValuesState = async (o: OpenPage) => {
  await o.page.waitForSelector('#cfgTest[data-state]', { state: 'attached' });
  return o.page.getAttribute('#cfgTest', 'data-state');
};

test('the Config card starts closed, with its summary line; the title opens and closes it, by click, Enter and Space; a reload closes it again', async () => {
  const o = await openPage(host.url, StubWallet.random());
  try {
    assert.equal(await o.page.textContent('#start p'), 'Create a Midnight Account with your EVM wallet. Free, no fees.');
    assert.equal(await isOpen(o), false);
    assert.equal(await o.page.isVisible('#cfgHead'), true);
    assert.equal(await o.page.textContent('#cfgHead h3'), 'Config');
    assert.equal(await o.page.textContent('#cfgSummary'), 'preprod · relay not set · UmbraDB not set');
    for (const id of ['#cfgProof', '#cfgSave', '#dockerLine']) assert.equal(await o.page.isVisible(id), false, id);
    await o.page.click('#cfgHead');
    assert.equal(await isOpen(o), true);
    assert.equal(await o.page.isVisible('#cfgProof'), true);
    await o.page.click('#cfgHead');
    assert.equal(await isOpen(o), false);
    await o.page.focus('#cfgHead');
    await o.page.keyboard.press('Enter');
    assert.equal(await isOpen(o), true, 'Enter opens it');
    await o.page.keyboard.press('Space');
    assert.equal(await isOpen(o), false, 'Space closes it');
    await o.page.click('#cfgHead');
    await o.page.fill('#cfgRelay', 'http://127.0.0.1:21002');
    await o.page.click('#cfgSave');
    await o.page.waitForFunction(() => document.getElementById('cfgMsg')!.textContent === 'Saved.');
    assert.equal(await o.page.textContent('#cfgSummary'), 'preprod · relay set · UmbraDB not set');
    await o.page.reload();
    await o.page.waitForSelector('body[data-ready="true"]', { timeout: 120_000 });
    assert.equal(await isOpen(o), false, 'closed after a reload, though it was open');
    assert.equal(await o.page.textContent('#cfgSummary'), 'preprod · relay set · UmbraDB not set');
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('"Use test values" fills the four fields from the page host, keeps the token field, and saves nothing until Save', async () => {
  const o = await openPage(testHost.url, StubWallet.random());
  try {
    assert.equal(await testValuesState(o), 'offered');
    assert.equal(await o.page.isVisible('#cfgTest'), false, 'inside the closed card');
    await o.page.click('#cfgHead');
    assert.equal(await o.page.textContent('#cfgTest'), 'Use test values');
    await o.page.fill('#cfgRelay', 'http://127.0.0.1:1');
    await o.page.fill('#cfgToken', '');
    const before = await storedSettings(o);
    await o.page.click('#cfgTest');
    assert.equal(await o.page.textContent('#cfgMsg'), 'Test values filled in. Paste the relay token, then Save.');
    assert.deepEqual(await fields(o), {
      cfgProof: 'http://127.0.0.1:21001',
      cfgRelay: 'http://127.0.0.1:21002',
      cfgUmbra: 'http://127.0.0.1:21003',
      cfgNetwork: 'undeployed',
      cfgToken: '',
      cfgIndexer: 'https://preprod-umbradb.zkdojo.com',
    });
    assert.equal(await storedSettings(o), before, 'nothing saved');
    assert.equal(before, undefined);
    assert.equal(await o.page.textContent('#cfgSummary'), 'preprod · relay not set · UmbraDB not set', 'the summary shows what is saved');
    await o.page.fill('#cfgToken', 'pasted-token');
    await o.page.click('#cfgSave');
    await o.page.waitForFunction(() => document.getElementById('cfgMsg')!.textContent === 'Saved.');
    assert.deepEqual(JSON.parse((await storedSettings(o))!), {
      proofServer: 'http://127.0.0.1:21001',
      relayUrl: 'http://127.0.0.1:21002',
      umbraUrl: 'http://127.0.0.1:21003',
      networkId: 'undeployed',
      umbraIndexerUrl: 'https://preprod-umbradb.zkdojo.com',
    });
    assert.equal(await o.page.textContent('#cfgSummary'), 'undeployed · relay set · UmbraDB set');
    const sent = o.requests.filter((r) => new URL(r.url).pathname === '/host/test-config');
    assert.equal(sent.length, 1, 'one request on load');
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('fields the host does not offer keep their values', async () => {
  const partial = await startHost({ PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0`, PAGE_HOST_TEST_RELAY: 'http://127.0.0.1:21002', PAGE_HOST_TEST_NETWORK: 'undeployed' });
  const o = await openPage(partial.url, StubWallet.random(), { umbraUrl: 'http://127.0.0.1:21009' });
  try {
    assert.equal(await testValuesState(o), 'offered');
    await o.page.click('#cfgHead');
    await o.page.click('#cfgTest');
    const f = await fields(o);
    assert.deepEqual([f.cfgProof, f.cfgRelay, f.cfgUmbra, f.cfgNetwork], ['http://localhost:6300', 'http://127.0.0.1:21002', 'http://127.0.0.1:21009', 'undeployed']);
  } finally {
    await o.close();
    await partial.close();
  }
});

test('no "Use test values" when the host has none, when the request fails, or when the answer is a page and not JSON', async () => {
  const none = await openPage(host.url, StubWallet.random());
  try {
    assert.equal(await testValuesState(none), 'none');
    await none.page.click('#cfgHead');
    assert.equal(await none.page.isVisible('#cfgTest'), false);
  } finally {
    await none.close();
  }
  for (const [what, handle] of [
    ['an error', (route: { abort(): Promise<void> }) => route.abort()],
    ['a page', (route: { fulfill(r: object): Promise<void> }) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>dev</title>' })],
  ] as const) {
    const o = await openPage(testHost.url, StubWallet.random(), undefined, (context) => context.route('**/host/test-config', handle as never));
    try {
      assert.equal(await testValuesState(o), 'none', what);
      await o.page.click('#cfgHead');
      assert.equal(await o.page.isVisible('#cfgTest'), false, what);
    } finally {
      await o.close();
    }
  }
});

test('the UmbraDB indexer shows its default; saving only it does not reload a connected page; another setting does', async () => {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub, { relayUrl: 'http://127.0.0.1:21002' });
  try {
    await o.page.click('#cfgHead');
    assert.equal(await o.page.inputValue('#cfgIndexer'), 'https://preprod-umbradb.zkdojo.com');
    assert.match((await o.page.textContent('label[for="cfgIndexer"]'))!, /^UmbraDB indexer/);
    await o.page.click('#connect');
    await o.page.waitForSelector('#cftCard', { state: 'visible' });
    await o.page.evaluate(() => ((window as { loadMark?: number }).loadMark = 1));
    await o.page.fill('#cfgIndexer', 'https://umbradb.example/');
    await o.page.click('#cfgSave');
    await o.page.waitForFunction(() => document.getElementById('cfgMsg')!.textContent === 'Saved.');
    await o.page.waitForTimeout(1500);
    assert.equal(await o.page.evaluate(() => (window as { loadMark?: number }).loadMark), 1, 'the page did not reload');
    assert.deepEqual(JSON.parse((await storedSettings(o))!), {
      proofServer: 'http://localhost:6300', relayUrl: 'http://127.0.0.1:21002', umbraUrl: '', networkId: 'preprod', umbraIndexerUrl: 'https://umbradb.example',
    });
    await o.page.fill('#cfgIndexer', 'umbradb');
    await o.page.click('#cfgSave');
    await o.page.waitForFunction(() => /^UmbraDB indexer: /.test(document.getElementById('cfgMsg')!.textContent ?? ''));
    await o.page.fill('#cfgIndexer', '');
    await o.page.click('#cfgSave');
    await o.page.waitForFunction(() => document.getElementById('cfgMsg')!.textContent === 'Saved.');
    assert.equal(JSON.parse((await storedSettings(o))!).umbraIndexerUrl, '');
    // A setting the session uses: the page reloads, and the card is closed again.
    await o.page.fill('#cfgRelay', 'http://127.0.0.1:21004');
    await Promise.all([o.page.waitForEvent('load'), o.page.click('#cfgSave')]);
    await o.page.waitForSelector('body[data-ready="true"]', { timeout: 120_000 });
    assert.equal(await o.page.evaluate(() => (window as { loadMark?: number }).loadMark), undefined, 'reloaded');
    assert.equal(await isOpen(o), false);
    assert.equal(await o.page.inputValue('#cfgIndexer'), '');
    assert.equal(stub.count('personal_sign'), 0);
  } finally {
    await o.close();
  }
});
