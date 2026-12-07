// The HTTP service around the JSON-RPC: loopback only, input checks, CORS, and logs without keys.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { assertLoopbackHost, startMock } from '../src/http.ts';
import { LIST_TOKENS_METHOD } from '../src/network.ts';
import { tokenAddress } from '../src/store.ts';
import {
  ALICE,
  BOB,
  CFT_AMOUNTS,
  CFT_CONTRACT,
  CFT_KIND,
  CFT_VIEWING_KEY,
  PASSPORT_AMOUNTS,
  PASSPORT_CONTRACT,
  PASSPORT_KIND,
  PASSPORT_VIEWING_KEY,
  balanceOfData,
  issueApiKey,
  post,
  rpc,
  startTestMock,
  type TestMock,
} from './helpers.ts';

describe('loopback only', () => {
  it('refuses to listen on a non-loopback address', async () => {
    for (const host of ['0.0.0.0', '::', '192.168.100.82']) {
      assert.throws(() => assertLoopbackHost(host), /loopback only/, host);
      await assert.rejects(
        startMock({ host, port: 0, corsOrigin: '*', log: () => {}, now: Date.now }),
        /loopback only/,
        host,
      );
    }
    for (const host of ['127.0.0.1', '::1', 'localhost']) {
      assert.doesNotThrow(() => assertLoopbackHost(host), host);
    }
  });
});

describe('service', () => {
  let mock: TestMock;
  let apiKey: string;

  before(async () => {
    mock = await startTestMock();
    apiKey = await issueApiKey(mock);
  });
  after(() => mock.close());

  it('checks a registration\'s five values', async () => {
    const valid = [CFT_KIND, CFT_CONTRACT, CFT_VIEWING_KEY, apiKey, ALICE];
    const cases: Array<[unknown, number]> = [
      [{ kind: CFT_KIND }, 400],
      [valid.slice(0, 4), 400],
      [['erc20-1', ...valid.slice(1)], 400],
      [[CFT_KIND, 'abcd', ...valid.slice(2)], 400],
      [[CFT_KIND, CFT_CONTRACT, 'not-hex', ...valid.slice(3)], 400],
      [[CFT_KIND, CFT_CONTRACT, CFT_VIEWING_KEY, apiKey, '0x1234'], 400],
      [[CFT_KIND, CFT_CONTRACT, CFT_VIEWING_KEY, 'never-issued', ALICE], 403],
      [valid, 201],
      [valid, 200],
      [[CFT_KIND, `0x${CFT_CONTRACT.toUpperCase()}`, CFT_VIEWING_KEY, apiKey, ALICE.toUpperCase().replace('0X', '0x')], 200],
    ];
    for (const [body, status] of cases) {
      assert.equal((await post(mock, '/registrations', body)).status, status, JSON.stringify(body));
    }
  });

  it('checks posted amounts', async () => {
    const token = CFT_AMOUNTS.tokens[0];
    const cases: Array<[unknown, number]> = [
      [{ ...CFT_AMOUNTS, tokens: [{ ...token, tokenType: CFT_CONTRACT }] }, 400],
      [{ ...CFT_AMOUNTS, tokens: [token, token] }, 400],
      [{ ...PASSPORT_AMOUNTS, tokens: [token] }, 400],
      [{ ...PASSPORT_AMOUNTS, tokens: [PASSPORT_AMOUNTS.tokens[0], PASSPORT_AMOUNTS.tokens[0]] }, 400],
      [{ ...CFT_AMOUNTS, tokens: [{ ...token, amount: 97500 }] }, 400],
      [{ ...CFT_AMOUNTS, tokens: [{ ...token, amount: '-1' }] }, 400],
      [{ ...CFT_AMOUNTS, tokens: [{ ...token, amount: (1n << 256n).toString() }] }, 400],
      [{ ...CFT_AMOUNTS, tokens: [{ ...token, symbol: 'TWELVECHARSX' }] }, 400],
      [{ ...CFT_AMOUNTS, tokens: [{ ...token, decimals: 37 }] }, 400],
      [{ ...CFT_AMOUNTS, tokens: [] }, 400],
      [{ ...PASSPORT_AMOUNTS, tokens: Array.from({ length: 257 }, (_, i) => ({ ...PASSPORT_AMOUNTS.tokens[0], tokenType: i.toString(16).padStart(64, '0') })) }, 400],
      [{ ...CFT_AMOUNTS, kind: 'cft-latest' }, 400],
      // The family decides the shape whatever the version.
      [{ ...CFT_AMOUNTS, kind: 'cft-v0.4.0-alpha.5', tokens: [{ ...token, tokenType: CFT_CONTRACT }] }, 400],
      [{ ...PASSPORT_AMOUNTS, kind: 'passport-v15', tokens: [token] }, 400],
      [CFT_AMOUNTS, 200],
    ];
    for (const [body, status] of cases) {
      assert.equal((await post(mock, '/mock/amounts', body)).status, status, JSON.stringify(body));
    }
  });

  it('takes an empty list from a passport account that holds nothing; it replaces the earlier amounts', async () => {
    await post(mock, '/registrations', [PASSPORT_KIND, PASSPORT_CONTRACT, PASSPORT_VIEWING_KEY, apiKey, BOB]);
    const posted = await post(mock, '/mock/amounts', PASSPORT_AMOUNTS);
    assert.equal(posted.status, 200);
    const token: string = posted.json.tokens[0].address;
    const balance = async () => BigInt((await rpc(mock, apiKey, 'eth_call', [{ to: token, data: balanceOfData(BOB) }, 'latest'])).result);
    assert.equal(await balance(), 3n);
    const empty = await post(mock, '/mock/amounts', { ...PASSPORT_AMOUNTS, tokens: [] });
    assert.deepEqual([empty.status, empty.json.tokens], [200, []]);
    assert.equal(await balance(), 0n);
  });

  it('answers 404 to an unknown route, 400 to a body that is not JSON, and 413 to a body over 1 MiB', async () => {
    assert.equal((await post(mock, '/nothing-here', {})).status, 404);
    const notJson = await fetch(`${mock.url}/registrations`, { method: 'POST', body: '[' });
    assert.equal(notJson.status, 400);
    const big = await fetch(`${mock.url}/mock/amounts`, { method: 'POST', body: 'x'.repeat((1 << 20) + 1) });
    assert.equal(big.status, 413);
  });

  it('answers the page\'s CORS preflight and sets the allowed origin on every answer', async () => {
    const preflight = await fetch(`${mock.url}/registrations`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://127.0.0.1:12345', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/);
    assert.equal((await post(mock, '/api-keys')).headers.get('access-control-allow-origin'), '*');
  });

  it('never writes an api key, a viewing key or a request body to its log', async () => {
    await post(mock, '/registrations', [CFT_KIND, CFT_CONTRACT, CFT_VIEWING_KEY, apiKey, ALICE]);
    await post(mock, '/mock/amounts', CFT_AMOUNTS);
    await rpc(mock, apiKey, 'eth_chainId');
    await rpc(mock, apiKey, 'eth_sendRawTransaction', ['0x02']);
    const log = mock.logs.join('\n');
    assert.ok(mock.logs.some((line) => line.endsWith(' eth_sendRawTransaction')), 'method names are logged');
    for (const secret of [apiKey, CFT_VIEWING_KEY, CFT_CONTRACT, 'api-key=']) {
      assert.equal(log.includes(secret), false, `log contains ${secret.slice(0, 8)}…`);
    }
  });
});

describe('registration kind: cft-<version> or passport-<version>', () => {
  let mock: TestMock;
  let apiKey: string;
  const register = (kind: unknown) => post(mock, '/registrations', [kind, CFT_CONTRACT, CFT_VIEWING_KEY, apiKey, ALICE]);

  before(async () => {
    mock = await startTestMock();
    apiKey = await issueApiKey(mock);
  });
  after(() => mock.close());

  it('accepts a release version or a commit, and answers the version it keeps with the registration', async () => {
    const accepted: Array<[string, string]> = [
      ['cft-5442686', '5442686'], // a short commit: the commit that adds UmbraCft
      ['passport-c20d05d', 'c20d05d'], // a short commit: Passport pull request 188
      ['passport-c20d05dc58ba50d862eddefd9f937e7fe394a120', 'c20d05dc58ba50d862eddefd9f937e7fe394a120'], // 40 hex
      ['cft-0.4.0-alpha.5', '0.4.0-alpha.5'], // a release version with a pre-release
      ['cft-v0.4.0-alpha.5', 'v0.4.0-alpha.5'], // the same, as OpenZeppelin tags its releases
      ['passport-v1.2.3', 'v1.2.3'],
      ['passport-v15', 'v15'], // Passport tags its versions v1 to v15
      ['cft-1.0.0-rc.1+build.7', '1.0.0-rc.1+build.7'], // a build part
      [`cft-1.0.0-${'a'.repeat(58)}`, `1.0.0-${'a'.repeat(58)}`], // 64 characters, the longest version
    ];
    for (const [kind, version] of accepted) {
      const { status, json } = await register(kind);
      assert.equal(status, 201, kind);
      assert.deepEqual(json.registration, { kind, version, contractAddress: CFT_CONTRACT, evmAddress: ALICE }, kind);
    }
  });

  it('refuses any other kind with 400 and the kind error', async () => {
    const refused: Array<[unknown, string]> = [
      ['cft-', 'no version'],
      ['passport-', 'no version'],
      ['cft-latest', 'a word, not a version'],
      ['erc20-1', 'another family'],
      ['cft5442686', 'no dash'],
      ['CFT-5442686', 'an upper-case family'],
      ['cft-C20D05D', 'an upper-case commit: refused, since git writes commits in lower case'],
      ['cft-C20d05d', 'a mixed-case commit'],
      ['cft-c20d05', 'a commit of 6 characters'],
      [`cft-${'a'.repeat(41)}`, 'a commit of 41 characters'],
      ['passport-g20d05d', 'not hex'],
      ['passport-c20d05d-dirty', 'a git-describe suffix'],
      ['cft-V1.2.3', 'an upper-case V'],
      ['cft-1.2.3.4', 'four numbers'],
      ['cft-01.2.3', 'a leading zero'],
      ['cft-1.2.3-', 'an empty pre-release'],
      ['cft-1.2.3+', 'an empty build part'],
      ['passport-v', 'v alone'],
      ['cft- 1.2.3', 'a space'],
      ['cft-1.2.3\n', 'a trailing newline'],
      [`cft-1.0.0-${'a'.repeat(59)}`, 'a version of 65 characters'],
      ['', 'empty'],
      [1, 'not a string'],
      [null, 'null'],
    ];
    for (const [kind, why] of refused) {
      const { status, json } = await register(kind);
      assert.equal(status, 400, `${JSON.stringify(kind)}: ${why}`);
      assert.match(json.error, /^kind must be cft-<version> or passport-<version>/, why);
    }
  });

  it('matches amounts to registrations by the whole kind: another version of the contract does not see them', async () => {
    const key = await issueApiKey(mock);
    assert.equal((await post(mock, '/registrations', ['cft-v0.4.0-alpha.5', CFT_CONTRACT, CFT_VIEWING_KEY, key, BOB])).status, 201);
    const token = tokenAddress(CFT_CONTRACT, null);
    const balance = async () => BigInt((await rpc(mock, key, 'eth_call', [{ to: token, data: balanceOfData(BOB) }, 'latest'])).result);
    assert.equal((await post(mock, '/mock/amounts', { ...CFT_AMOUNTS, kind: 'cft-5442686' })).status, 200);
    assert.equal(await balance(), 0n, 'amounts posted under another version');
    assert.equal((await post(mock, '/mock/amounts', { ...CFT_AMOUNTS, kind: 'cft-v0.4.0-alpha.5' })).status, 200);
    assert.equal(await balance(), 97500n);
    const listed = (await rpc(mock, key, LIST_TOKENS_METHOD, [BOB])).result;
    assert.deepEqual(listed.map((entry: any) => entry.kind), ['cft-v0.4.0-alpha.5']);
  });
});
