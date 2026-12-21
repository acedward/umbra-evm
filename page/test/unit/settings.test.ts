// The page's settings in Node, with an in-memory localStorage: the site's values over the defaults, the user's own
// values over the site's (only those that differ are kept), going back to the site's, earlier pages' storage dropped,
// which changes reload an open session, the site's values from the page's host, and the Settings card's closed line.

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import {
  configSummary,
  DEFAULTS,
  hostSettings,
  loadSettings,
  myOverrides,
  otherRelayNetwork,
  resetSettings,
  saveSettings,
  sessionSettingsDiffer,
  type Settings,
  type SiteSettings,
} from '../../src/settings.ts';

const KEY = 'umbra-evm:my-settings';
const local = new Map<string, string>();
const session = new Map<string, string>();
const storage = (m: Map<string, string>) => ({
  getItem: (k: string) => m.get(k) ?? null,
  setItem: (k: string, v: string) => void m.set(k, String(v)),
  removeItem: (k: string) => void m.delete(k),
});
(globalThis as { localStorage?: unknown }).localStorage = storage(local);
(globalThis as { sessionStorage?: unknown }).sessionStorage = storage(session);
beforeEach(() => {
  local.clear();
  session.clear();
});

const SITE: SiteSettings = { proofServer: 'http://127.0.0.1:21001', relayUrl: 'http://127.0.0.1:21002', networkId: 'preview' };
const SITE_SETTINGS: Settings = { proofServer: 'http://127.0.0.1:21001', relayUrl: 'http://127.0.0.1:21002', networkId: 'preview' };

test('with nothing saved: the site\'s values over the defaults', () => {
  assert.deepEqual(loadSettings({}), DEFAULTS);
  assert.deepEqual(loadSettings(SITE), SITE_SETTINGS);
  assert.deepEqual(loadSettings({ relayUrl: 'http://127.0.0.1:21002' }), { ...DEFAULTS, relayUrl: 'http://127.0.0.1:21002' });
});

test('Save keeps only the values that differ from the site\'s; they go over the site\'s values', () => {
  const mine = { ...SITE_SETTINGS, proofServer: ' http://localhost:6300/ ' };
  assert.deepEqual(saveSettings(mine, SITE), { ...SITE_SETTINGS, proofServer: 'http://localhost:6300' });
  assert.deepEqual(JSON.parse(local.get(KEY)!), { proofServer: 'http://localhost:6300' });
  assert.deepEqual(loadSettings(SITE), { ...SITE_SETTINGS, proofServer: 'http://localhost:6300' });
  // The site changes its relay: a browser that kept only its own proof server follows it.
  assert.deepEqual(loadSettings({ ...SITE, relayUrl: 'https://relay.example' }), { ...SITE_SETTINGS, proofServer: 'http://localhost:6300', relayUrl: 'https://relay.example' });
});

test('saving the site\'s own values keeps nothing; Use this site\'s settings forgets the user\'s values', () => {
  saveSettings({ ...SITE_SETTINGS, networkId: 'preprod' }, SITE);
  assert.deepEqual(myOverrides(), { networkId: 'preprod' });
  saveSettings(SITE_SETTINGS, SITE);
  assert.equal(local.get(KEY), undefined);
  saveSettings({ ...SITE_SETTINGS, networkId: 'preprod' }, SITE);
  resetSettings();
  assert.deepEqual(myOverrides(), {});
  assert.deepEqual(loadSettings(SITE), SITE_SETTINGS);
});

test('a bad value is refused with the setting\'s name, and nothing is saved', () => {
  assert.throws(() => saveSettings({ ...SITE_SETTINGS, proofServer: 'localhost:6300' }, SITE), /^Error: Proof server: /);
  assert.throws(() => saveSettings({ ...SITE_SETTINGS, relayUrl: 'ftp://relay.example' }, SITE), /^Error: Relay: /);
  assert.throws(() => saveSettings({ ...SITE_SETTINGS, networkId: 'Preprod!' }, SITE), /^Error: Network: /);
  assert.equal(local.get(KEY), undefined);
});

test('an earlier page\'s settings and relay token are dropped, not used', () => {
  local.set('umbra-evm:settings', JSON.stringify({ proofServer: 'http://127.0.0.1:9', relayUrl: 'http://127.0.0.1:9', umbraUrl: 'http://127.0.0.1:9', networkId: 'preprod' }));
  session.set('umbra-evm:relay-token', 'old-token');
  assert.deepEqual(loadSettings(SITE), SITE_SETTINGS);
  assert.equal(local.get('umbra-evm:settings'), undefined);
  assert.equal(session.get('umbra-evm:relay-token'), undefined);
});

test('saved values that are not settings are ignored', () => {
  local.set(KEY, JSON.stringify({ umbraUrl: 'http://127.0.0.1:9', networkId: 7, relayUrl: 'https://relay.example' }));
  assert.deepEqual(loadSettings(SITE), { ...SITE_SETTINGS, relayUrl: 'https://relay.example' });
});

test('a change to any setting reloads an open session', () => {
  assert.equal(sessionSettingsDiffer(SITE_SETTINGS, { ...SITE_SETTINGS }), false);
  for (const key of ['proofServer', 'relayUrl', 'networkId'] as const) {
    assert.equal(sessionSettingsDiffer(SITE_SETTINGS, { ...SITE_SETTINGS, [key]: 'http://other.example' }), true, key);
  }
});

const answer = (status: number, type: string, body: string) => async () => new Response(body, { status, headers: { 'content-type': type } });

test('the site\'s values from the page host: only the three known strings; none on 404, an error, or a page instead of JSON', async () => {
  const asked: string[] = [];
  const values = await hostSettings(async (url) => {
    asked.push(String(url));
    return new Response(JSON.stringify({ ...SITE, umbraUrl: 'http://127.0.0.1:21003', token: 'x', projectId: 'y' }), { headers: { 'content-type': 'application/json' } });
  });
  assert.deepEqual(asked, ['/host/config']);
  assert.deepEqual(values, SITE);
  assert.deepEqual(await hostSettings(answer(200, 'application/json', '{"relayUrl":"http://127.0.0.1:21002","networkId":7}')), { relayUrl: 'http://127.0.0.1:21002' });
  assert.deepEqual(await hostSettings(answer(200, 'application/json', '{}')), {});
  assert.deepEqual(await hostSettings(answer(404, 'text/plain', 'not found')), {});
  assert.deepEqual(await hostSettings(answer(200, 'text/html', '<!doctype html><title>page</title>')), {});
  assert.deepEqual(await hostSettings(answer(200, 'application/json', 'not json')), {});
  assert.deepEqual(await hostSettings(async () => { throw new TypeError('fetch failed'); }), {});
});

test('the Settings card\'s closed line: the network, a missing relay, and whose settings are in use', () => {
  assert.equal(configSummary(DEFAULTS, false), 'preprod · no relay · this site\'s settings');
  assert.equal(configSummary(SITE_SETTINGS, false), 'preview · this site\'s settings');
  assert.equal(configSummary(SITE_SETTINGS, true), 'preview · your own settings');
});

test('otherRelayNetwork names the relay\'s network only when it differs from the page\'s', () => {
  assert.equal(otherRelayNetwork('preprod', 'preview'), 'preview');
  assert.equal(otherRelayNetwork('preview', 'preview'), undefined);
  assert.equal(otherRelayNetwork('preview', undefined), undefined);
  assert.equal(otherRelayNetwork('preview', ''), undefined);
  assert.equal(otherRelayNetwork('preview', 42), undefined);
});
