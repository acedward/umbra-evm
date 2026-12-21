// The network's standard tokens the Confidential token card lists, and how their amounts read: UmbraCFT-A has 6
// decimals, so story 3's 100,000 base units are 0.1 UmbraCFT-A in the page; UmbraCFT-C has none, so they are 100000.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatAmount, parseAmount } from '../../src/cft/amounts.ts';
import { standardTokens } from '../../src/cft/standard-tokens.ts';
import { tokenFieldsProblem } from '../../src/umbradb-wallet.ts';

test('Preprod has exactly UmbraCFT-A (6 decimals) and UmbraCFT-C (0 decimals); a local network has none', () => {
  assert.deepEqual(standardTokens('preprod').map((t) => [t.name, t.symbol, t.decimals, t.address]), [
    ['UmbraCFT-A', 'UmbraCFT-A', 6, '4537472bb5a76245a672aa7753bc8deab56903b380a4d9e7f7413e5af4636b5b'],
    ['UmbraCFT-C', 'UmbraCFT-C', 0, '760e67d978df2238fd310dbe487f2a7bb0f78a9ef235f8074126b6b7fad6bd51'],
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
  assert.equal(parseAmount('0.0000001', 6), undefined, 'more places than the token has');
});

test('story 3 on UmbraCFT-C, which has no decimals: whole numbers only', () => {
  assert.equal(parseAmount('100000', 0), 100_000n);
  assert.equal(parseAmount('2500', 0), 2_500n);
  assert.equal(formatAmount(97_500n, 0), '97500');
  assert.equal(formatAmount(2_500n, 0), '2500');
  assert.equal(parseAmount('5.5', 0), undefined, 'a fraction of a token that has no decimals');
  assert.equal(parseAmount('100000.0', 0), undefined, 'no decimal point at all');
  assert.equal(parseAmount('0', 0), undefined, 'above zero');
});
