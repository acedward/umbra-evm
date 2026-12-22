// The Settings card in Chromium, proof-free: it is closed on every load and opens from its title; the page uses the
// site's values from its host with nothing saved; a value the user changes is kept, and only that one; "Use this
// site's settings" forgets it; without the host's values the page uses its defaults; a change reloads a connected page.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { StubWallet } from '../evm-stub.ts';
import { dumpStorage, openPage, standIn, startHost, type OpenPage, type RunningHost, type StandIn } from './harness.ts';

const SITE = {
  PAGE_HOST_PROOF_SERVER: 'http://127.0.0.1:21001',
  PAGE_HOST_RELAY: 'http://127.0.0.1:21002',
  PAGE_HOST_NETWORK: 'undeployed',
};

let indexer: StandIn;
let host: RunningHost;
let siteHost: RunningHost;
before(async () => {
  // An indexer that knows no contract.
  indexer = await standIn((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"contractAction":null}}'));
  host = await startHost({ PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0` });
  siteHost = await startHost({ PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0`, ...SITE });
});
after(async () => {
  await host.close();
  await siteHost.close();
  await indexer.close();
});

const isOpen = (o: OpenPage) => o.page.evaluate(() => (document.getElementById('cfgBox') as HTMLDetailsElement).open);
const fields = (o: OpenPage) => o.page.evaluate(() =>
  Object.fromEntries(['cfgProof', 'cfgRelay', 'cfgNetwork'].map((id) => [id, (document.getElementById(id) as HTMLInputElement).value])));
const stored = async (o: OpenPage) => (JSON.parse(await dumpStorage(o.page)) as { local: Record<string, string> }).local['umbra-evm:my-settings'];
/** Waits until the card shows `summary`: the host's values arrive after the page loads. */
const summaryIs = (o: OpenPage, summary: string) =>
  o.page.waitForFunction((s) => document.getElementById('cfgSummary')!.textContent === s, summary, { timeout: 10_000 });

test('the Settings card starts closed, with its summary line; the title opens and closes it, by click, Enter and Space; a reload closes it again', async () => {
  const o = await openPage(host.url, StubWallet.random());
  try {
    assert.equal(await o.page.textContent('#start p'), 'Create a Midnight Account with your EVM wallet. Free, no fees.');
    assert.equal(await isOpen(o), false);
    assert.equal(await o.page.isVisible('#cfgHead'), true);
    assert.equal(await o.page.textContent('#cfgHead h3'), 'Settings');
    await summaryIs(o, 'preprod · no relay · this site\'s settings');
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
    assert.equal(await o.page.textContent('#cfgSummary'), 'preprod · your own settings');
    await o.page.reload();
    await o.page.waitForSelector('body[data-ready="true"]', { timeout: 120_000 });
    assert.equal(await isOpen(o), false, 'closed after a reload, though it was open');
    await summaryIs(o, 'preprod · your own settings');
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('the site\'s values are used with nothing saved; Save keeps only the value changed; "Use this site\'s settings" forgets it', async () => {
  const o = await openPage(siteHost.url, StubWallet.random());
  try {
    await summaryIs(o, 'undeployed · this site\'s settings');
    assert.deepEqual(await fields(o), { cfgProof: 'http://127.0.0.1:21001', cfgRelay: 'http://127.0.0.1:21002', cfgNetwork: 'undeployed' });
    assert.equal(await o.page.textContent('#dockerLine'), 'docker run --rm -p 127.0.0.1:21001:6300 midnightntwrk/proof-server:9.0.2');
    assert.equal(await stored(o), undefined, 'nothing saved');
    await o.page.click('#cfgHead');
    assert.equal(await o.page.isVisible('#cfgReset'), false, 'nothing to go back from');
    await o.page.fill('#cfgProof', 'http://localhost:6300/');
    await o.page.click('#cfgSave');
    await o.page.waitForFunction(() => document.getElementById('cfgMsg')!.textContent === 'Saved.');
    assert.deepEqual(JSON.parse((await stored(o))!), { proofServer: 'http://localhost:6300' });
    assert.equal(await o.page.textContent('#cfgSummary'), 'undeployed · your own settings');
    assert.equal(await o.page.isVisible('#cfgReset'), true);
    assert.equal(await o.page.textContent('#cfgReset'), 'Use this site\'s settings');
    await o.page.click('#cfgReset');
    assert.equal(await o.page.textContent('#cfgMsg'), 'This site\'s settings are in use again.');
    assert.equal(await stored(o), undefined);
    assert.deepEqual(await fields(o), { cfgProof: 'http://127.0.0.1:21001', cfgRelay: 'http://127.0.0.1:21002', cfgNetwork: 'undeployed' });
    assert.equal(await o.page.textContent('#cfgSummary'), 'undeployed · this site\'s settings');
    assert.equal(await o.page.isVisible('#cfgReset'), false);
    assert.equal(o.requests.filter((r) => new URL(r.url).pathname === '/host/config').length, 1, 'one request on load');
    assert.deepEqual(o.consoleErrors, []);
  } finally {
    await o.close();
  }
});

test('a value the user saved goes over the site\'s; the site\'s other values still apply', async () => {
  const o = await openPage(siteHost.url, StubWallet.random(), { relayUrl: 'http://127.0.0.1:21009' });
  try {
    await summaryIs(o, 'preprod · your own settings');
    // The harness keeps all three as the user's: proof server and network are its defaults.
    assert.deepEqual(await fields(o), { cfgProof: 'http://localhost:6300', cfgRelay: 'http://127.0.0.1:21009', cfgNetwork: 'preprod' });
  } finally {
    await o.close();
  }
});

test('without the host\'s values (an error, or a page instead of JSON) the page uses its defaults', async () => {
  for (const [what, handle] of [
    ['an error', (route: { abort(): Promise<void> }) => route.abort()],
    ['a page', (route: { fulfill(r: object): Promise<void> }) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>dev</title>' })],
  ] as const) {
    const o = await openPage(siteHost.url, StubWallet.random(), undefined, (context) => context.route('**/host/config', handle as never));
    try {
      await summaryIs(o, 'preprod · no relay · this site\'s settings');
      assert.deepEqual(await fields(o), { cfgProof: 'http://localhost:6300', cfgRelay: '', cfgNetwork: 'preprod' }, what);
    } finally {
      await o.close();
    }
  }
});

test('a changed setting reloads a connected page, and the card is closed again', async () => {
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub, { relayUrl: 'http://127.0.0.1:21002' });
  try {
    await o.page.click('#connect');
    await o.page.waitForSelector('#cftCard', { state: 'visible' });
    await o.page.evaluate(() => ((window as { loadMark?: number }).loadMark = 1));
    await o.page.click('#cfgHead');
    await o.page.fill('#cfgNetwork', 'Preprod!');
    await o.page.click('#cfgSave');
    await o.page.waitForFunction(() => /^Network: /.test(document.getElementById('cfgMsg')!.textContent ?? ''));
    assert.equal(await o.page.evaluate(() => (window as { loadMark?: number }).loadMark), 1, 'a refused value reloads nothing');
    await o.page.fill('#cfgNetwork', 'preprod');
    await o.page.fill('#cfgRelay', 'http://127.0.0.1:21004');
    await Promise.all([o.page.waitForEvent('load'), o.page.click('#cfgSave')]);
    await o.page.waitForSelector('body[data-ready="true"]', { timeout: 120_000 });
    assert.equal(await o.page.evaluate(() => (window as { loadMark?: number }).loadMark), undefined, 'reloaded');
    assert.equal(await isOpen(o), false);
    assert.equal(await o.page.inputValue('#cfgRelay'), 'http://127.0.0.1:21004');
    assert.equal(stub.count('personal_sign'), 0);
  } finally {
    await o.close();
  }
});
