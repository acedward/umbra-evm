// The short forms of long values (short.ts) and the balances table's Passport row cells (ui.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { shortAddress, shortTokenId, shorten } from '../../src/short.ts';

test('a hex id is 6...6 as an address and 4...4 as a token id', () => {
  const account = '5db030c1f0a6b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071a4f5cb7';
  assert.equal(shortAddress(account), '5db030...4f5cb7');
  const tokenType = '5ff328a07b4c1d2e3f405162738495a6b7c8d9e0f1a2b3c4d5e6f708192ae652';
  assert.equal(shortTokenId(tokenType), '5ff3...e652');
});

test('a 0x value keeps 0x and then 6...6 of its hex digits', () => {
  assert.equal(shortAddress('0xdc4fe5a1b2c3d4e5f60718293a4b5c6d7e78aa57'), '0xdc4fe5...78aa57');
  assert.equal(shortAddress('0XAB12CD34EF56AB12CD34EF56AB12CD34EF56AB12'), '0XAB12CD...56AB12');
});

test('a Bech32m address keeps its prefix through the separator 1, then 6...6', () => {
  const shielded = `mn_shield-addr_preprod1qpzry9${'x8gf2tvdw0s3jn54khce6mua7l'.repeat(4)}mua7lq`;
  assert.equal(shortAddress(shielded), 'mn_shield-addr_preprod1qpzry9...mua7lq');
  assert.equal(shortAddress(`mn_addr_preprod1w0s3jn${'x8gf2t'.repeat(8)}khce6m`), 'mn_addr_preprod1w0s3jn...khce6m');
  // A hex string holds the digit 1 too: it is not read as Bech32m.
  assert.equal(shortAddress('1111111111111111111111111111111122222222222222222222222222222222'), '111111...222222');
});

test('a value already short, or one the short form would not shorten, is shown as it is', () => {
  assert.equal(shortAddress('abc'), 'abc');
  assert.equal(shortAddress('0x1234'), '0x1234');
  assert.equal(shortAddress('123456789012345'), '123456789012345', '15 characters: 6 + "..." + 6 is no shorter');
  assert.equal(shortAddress('1234567890123456'), '123456...123456');
  assert.equal(shortTokenId('12345678901'), '12345678901');
  assert.equal(shorten('mn_shield-addr_preprod1qqqq', 6), 'mn_shield-addr_preprod1qqqq');
});

test('a Passport account row: the token symbol over its id 4...4, and the unspent coins', async () => {
  const { holdingCells } = await import('../../src/ui.ts');
  const colorHex = '5ff328a07b4c1d2e3f405162738495a6b7c8d9e0f1a2b3c4d5e6f708192ae652';
  const coin = (n: number, spent: boolean, mtIndex?: string) => ({ nonceHex: String(n).repeat(64).slice(0, 64), colorHex, value: '5', spent, mtIndex });
  assert.deepEqual(holdingCells({ colorHex, balance: 5n, coins: [coin(1, false, '7')] }), { name: 'S5FF328', id: '5ff3...e652', coins: '1', waiting: 0 });
  assert.deepEqual(holdingCells({ colorHex, balance: 10n, coins: [coin(1, false, '7'), coin(2, true, '8'), coin(3, false)] }), { name: 'S5FF328', id: '5ff3...e652', coins: '2', waiting: 1 });
});
