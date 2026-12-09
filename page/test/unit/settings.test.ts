// The page's settings in Node, with an in-memory localStorage: the UmbraDB indexer setting (default, round trip, empty,
// refused, older saved settings), which changes reload an open session, the test values the page's host offers, and
// the Config card's closed line.

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import {
  configSummary,
  DEFAULTS,
  hostTestValues,
  loadSettings,
  otherRelayNetwork,
  saveSettings,
  sessionSettingsDiffer,
  type Settings,
} from '../../src/settings.ts';

const KEY = 'umbra-evm:settings';
const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
};
beforeEach(() => store.clear());

const SAVED: Settings = {
  proofServer: 'http://127.0.0.1:21001',
  relayUrl: 'http://127.0.0.1:21002',
  umbraUrl: 'http://127.0.0.1:21003',
  networkId: 'preprod',
  umbraIndexerUrl: 'https://umbradb.example',
};

test('the UmbraDB indexer defaults to the Preprod UmbraDB', () => {
  assert.equal(DEFAULTS.umbraIndexerUrl, 'https://preprod-umbradb.zkdojo.com');
  assert.equal(loadSettings().umbraIndexerUrl, 'https://preprod-umbradb.zkdojo.com');
});

test('saved and loaded with the other settings; trailing slashes dropped; an empty value saves as empty', () => {
  assert.deepEqual(saveSettings({ ...SAVED, umbraIndexerUrl: ' https://umbradb.example/ ' }), SAVED);
  assert.deepEqual(JSON.parse(store.get(KEY)!), SAVED);
  assert.deepEqual(loadSettings(), SAVED);
  assert.equal(saveSettings({ ...SAVED, umbraIndexerUrl: '  ' }).umbraIndexerUrl, '');
  assert.equal(loadSettings().umbraIndexerUrl, '', 'an empty value stays empty, not the default');
});

test('a value that is not an http or https URL is refused with the setting\'s name, and nothing is saved', () => {
  for (const bad of ['umbradb', 'ftp://umbradb.example']) {
    assert.throws(() => saveSettings({ ...SAVED, umbraIndexerUrl: bad }), /^Error: UmbraDB indexer: /);
  }
  assert.equal(store.get(KEY), undefined);
});

test('settings saved without the field load with the default and keep their values', () => {
  const older: Partial<Settings> = { ...SAVED };
  delete older.umbraIndexerUrl;
  store.set(KEY, JSON.stringify(older));
  assert.deepEqual(loadSettings(), { ...older, umbraIndexerUrl: 'https://preprod-umbradb.zkdojo.com' });
});

test('only a change to a setting the session uses reloads it; the UmbraDB indexer alone does not', () => {
  assert.equal(sessionSettingsDiffer(SAVED, { ...SAVED, umbraIndexerUrl: '' }), false);
  for (const key of ['proofServer', 'relayUrl', 'umbraUrl', 'networkId'] as const) {
    assert.equal(sessionSettingsDiffer(SAVED, { ...SAVED, [key]: 'http://other.example' }), true, key);
  }
});

const answer = (status: number, type: string, body: string) => async () => new Response(body, { status, headers: { 'content-type': type } });

test('test values from the page host: only the four known strings; none on 204, 404, an error, or a page instead of JSON', async () => {
  const all = { proofServer: 'http://127.0.0.1:21001', relayUrl: 'http://127.0.0.1:21002', umbraUrl: 'http://127.0.0.1:21003', networkId: 'preprod' };
  const asked: string[] = [];
  const values = await hostTestValues(async (url) => {
    asked.push(String(url));
    return new Response(JSON.stringify({ ...all, token: 'x', projectId: 'y' }), { headers: { 'content-type': 'application/json' } });
  });
  assert.deepEqual(asked, ['/host/test-config']);
  assert.deepEqual(values, all);
  assert.deepEqual(await hostTestValues(answer(200, 'application/json', '{"relayUrl":"http://127.0.0.1:21002","networkId":7}')), { relayUrl: 'http://127.0.0.1:21002' });
  assert.equal(await hostTestValues(async () => new Response(null, { status: 204 })), undefined);
  assert.equal(await hostTestValues(answer(404, 'text/plain', 'not found')), undefined);
  assert.equal(await hostTestValues(answer(200, 'text/html', '<!doctype html><title>page</title>')), undefined);
  assert.equal(await hostTestValues(answer(200, 'application/json', '{}')), undefined);
  assert.equal(await hostTestValues(answer(200, 'application/json', 'not json')), undefined);
  assert.equal(await hostTestValues(async () => { throw new TypeError('fetch failed'); }), undefined);
});

test('the Config card\'s closed line: network, relay and UmbraDB set or not', () => {
  assert.equal(configSummary(DEFAULTS), 'preprod · relay not set · UmbraDB not set');
  assert.equal(configSummary(SAVED), 'preprod · relay set · UmbraDB set');
});

test('otherRelayNetwork names the relay\'s network only when it differs from Config\'s', () => {
  assert.equal(otherRelayNetwork('preprod', 'preview'), 'preview');
  assert.equal(otherRelayNetwork('preview', 'preview'), undefined);
  assert.equal(otherRelayNetwork('preview', undefined), undefined);
  assert.equal(otherRelayNetwork('preview', ''), undefined);
  assert.equal(otherRelayNetwork('preview', 42), undefined);
});
