// The network's standard tokens the Confidential token card lists, and how their amounts read: UmbraCFT-A has 6
// decimals, so story 3's 100,000 base units are 0.1 UmbraCFT-A in the page.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatAmount, parseAmount } from '../../src/cft/amounts.ts';
import { standardTokens } from '../../src/cft/standard-tokens.ts';
import { tokenFieldsProblem } from '../../src/umbradb.ts';

test('Preprod has exactly UmbraCFT-A (6 decimals) and UmbraCFT-B (18 decimals); a local network has none', () => {
  assert.deepEqual(standardTokens('preprod').map((t) => [t.name, t.symbol, t.decimals, t.address]), [
    ['UmbraCFT-A', 'UmbraCFT-A', 6, '4537472bb5a76245a672aa7753bc8deab56903b380a4d9e7f7413e5af4636b5b'],
    ['UmbraCFT-B', 'UmbraCFT-B', 18, '3a925d38607453d573553367c73ad747a164ee56f9077faf25c40ea550428066'],
  ]);
  assert.deepEqual(standardTokens('undeployed'), []);
  for (const t of standardTokens('preprod')) assert.equal(tokenFieldsProblem(t), undefined, `${t.symbol} can be watched in MetaMask`);
});

test('the fields UmbraDB and MetaMask cannot show are named', () => {
  assert.match(tokenFieldsProblem({ name: 'Token', symbol: 'T', decimals: 0 }) ?? '', /symbol/);
  assert.match(tokenFieldsProblem({ name: 'Token', symbol: 'TWELVECHARSX', decimals: 0 }) ?? '', /symbol/);
  assert.match(tokenFieldsProblem({ name: '', symbol: 'TT', decimals: 0 }) ?? '', /name/);
  assert.match(tokenFieldsProblem({ name: 'Token', symbol: 'TT', decimals: 37 }) ?? '', /decimals/);
});

test('story 3 on UmbraCFT-A in the page\'s unit: mint 0.1, send 0.0025, 0.0975 left', () => {
  assert.equal(parseAmount('0.1', 6), 100_000n);
  assert.equal(parseAmount('0.0025', 6), 2_500n);
  assert.equal(formatAmount(97_500n, 6), '0.0975');
  assert.equal(formatAmount(2_500n, 6), '0.0025');
  assert.equal(formatAmount(10n ** 18n, 18), '1');
  assert.equal(parseAmount('0.0000001', 6), undefined, 'more places than the token has');
});
