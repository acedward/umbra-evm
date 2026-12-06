// The HTTP service around the JSON-RPC: loopback only, input checks, CORS, and logs without keys.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { assertLoopbackHost, startMock } from '../src/http.ts';
import {
  ALICE,
  CFT_AMOUNTS,
  CFT_CONTRACT,
  CFT_VIEWING_KEY,
  PASSPORT_AMOUNTS,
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
    const valid = ['cft-1', CFT_CONTRACT, CFT_VIEWING_KEY, apiKey, ALICE];
    const cases: Array<[unknown, number]> = [
      [{ kind: 'cft-1' }, 400],
      [valid.slice(0, 4), 400],
      [['cft-2', ...valid.slice(1)], 400],
      [['passport-2', ...valid.slice(1)], 400],
      [['cft-1', 'abcd', ...valid.slice(2)], 400],
      [['cft-1', CFT_CONTRACT, 'not-hex', ...valid.slice(3)], 400],
      [['cft-1', CFT_CONTRACT, CFT_VIEWING_KEY, apiKey, '0x1234'], 400],
      [['cft-1', CFT_CONTRACT, CFT_VIEWING_KEY, 'never-issued', ALICE], 403],
      [valid, 201],
      [valid, 200],
      [['cft-1', `0x${CFT_CONTRACT.toUpperCase()}`, CFT_VIEWING_KEY, apiKey, ALICE.toUpperCase().replace('0X', '0x')], 200],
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
      [{ ...CFT_AMOUNTS, kind: 'cft-9' }, 400],
      [CFT_AMOUNTS, 200],
    ];
    for (const [body, status] of cases) {
      assert.equal((await post(mock, '/mock/amounts', body)).status, status, JSON.stringify(body));
    }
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
    await post(mock, '/registrations', ['cft-1', CFT_CONTRACT, CFT_VIEWING_KEY, apiKey, ALICE]);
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
