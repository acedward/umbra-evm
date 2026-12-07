// A confidential token's amounts as shown and as typed, with the token's decimals.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatAmount, parseAmount } from '../../src/cft/amounts.ts';

test('amounts are shown with the token\'s decimals, trailing zeros dropped', () => {
  assert.equal(formatAmount(97_500n, 0), '97500');
  assert.equal(formatAmount(97_500n, 2), '975');
  assert.equal(formatAmount(97_525n, 2), '975.25');
  assert.equal(formatAmount(5n, 3), '0.005');
  assert.equal(formatAmount(0n, 2), '0');
});

test('typed amounts: base units with at most the token\'s decimals, above zero', () => {
  assert.equal(parseAmount('975', 2), 97_500n);
  assert.equal(parseAmount(' 975.25 ', 2), 97_525n);
  assert.equal(parseAmount('0.005', 3), 5n);
  assert.equal(parseAmount('2500', 0), 2_500n);
  for (const [text, decimals] of [['0', 0], ['0.00', 2], ['1.5', 0], ['1.005', 2], ['-1', 0], ['1e3', 0], ['', 0], ['1.', 2]] as const) {
    assert.equal(parseAmount(text, decimals), undefined, `${text} with ${decimals}`);
  }
  for (const v of [1n, 2_500n, 97_500n, 123_456_789n]) assert.equal(parseAmount(formatAmount(v, 4), 4), v);
});
