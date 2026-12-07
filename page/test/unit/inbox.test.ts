// The browser inbox (noble X25519, HKDF-SHA256, AES-256-GCM) against Passport's Node original.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ENTRY_SIZE, generateEncKeyPair, openInboxEntry, sealInboxEntry, type PlainCoin,
} from '../../vendor/passport/src/wallet/inbox.js';
import { hex, unhex, upstream } from './upstream.js';

const coin: PlainCoin = {
  nonce: Uint8Array.from({ length: 32 }, (_, i) => 0xa0 ^ i),
  color: Uint8Array.from({ length: 32 }, (_, i) => 0x50 + i),
  value: 2n ** 128n - 1n - 12345n,
};

// Sealed by the Node original to the key whose secret is 01 02 … 20.
const VECTOR = {
  sk: '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20',
  pk: '07a37cbc142093c8b755dc1b10e86cb426374ad16aa853ed0bdfc0b2b86d1c7c',
  entry:
    '010152652a51854c6f8f9f9adfc7cda5aaa3caf2c037278dcbab3d6e663a11fc254295b75f4f46d3e17aadbe5d7390d5d59332054066b04d0ed40a6e4afbc2ff267dabc65cc77b498c55355210bf79808f3799d3c4b603c5ff9a0558517d40d1d14116f904617a274cfeaf59bffb270411082ddf874e110facab14f431fee4dbcd27b93ceabd5490057585a191680000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
};

function sameCoin(actual: PlainCoin | null, expected: PlainCoin): void {
  assert.ok(actual, 'the entry opens');
  assert.equal(hex(actual.nonce), hex(expected.nonce));
  assert.equal(hex(actual.color), hex(expected.color));
  assert.equal(actual.value, expected.value);
}

test('opens the fixed vector the Node original sealed', () => {
  sameCoin(openInboxEntry(unhex(VECTOR.sk), unhex(VECTOR.entry)), coin);
});

test('seal and open round trip; layout and zero padding', () => {
  const keys = generateEncKeyPair();
  const entry = sealInboxEntry(keys.publicKey, coin);
  assert.equal(entry.length, ENTRY_SIZE);
  assert.equal(entry[0], 1);
  assert.equal(entry[1], 1);
  assert.ok(entry.subarray(142).every((b) => b === 0), 'padding is zero');
  sameCoin(openInboxEntry(keys.secretKey, entry), coin);
});

test('the Node original opens what the browser seals, and the reverse', async () => {
  const node = await upstream('inbox');
  const browserKeys = generateEncKeyPair();
  const nodeKeys = node.generateEncKeyPair();
  sameCoin(node.openInboxEntry(browserKeys.secretKey, sealInboxEntry(browserKeys.publicKey, coin)), coin);
  sameCoin(openInboxEntry(nodeKeys.secretKey, node.sealInboxEntry(nodeKeys.publicKey, coin)), coin);
  sameCoin(openInboxEntry(browserKeys.secretKey, node.sealInboxEntry(browserKeys.publicKey, coin)), coin);
});

test('skips entries it must skip: other key, tampering, unknown version or suite, wrong length', () => {
  const keys = generateEncKeyPair();
  const other = generateEncKeyPair();
  const entry = sealInboxEntry(keys.publicKey, coin);
  assert.equal(openInboxEntry(other.secretKey, entry), null);
  for (const at of [2, 40, 50, 70, 141]) {
    const bad = entry.slice();
    bad[at] ^= 1;
    assert.equal(openInboxEntry(keys.secretKey, bad), null, `byte ${at} flipped`);
  }
  const version = entry.slice();
  version[0] = 2;
  assert.equal(openInboxEntry(keys.secretKey, version), null);
  const suite = entry.slice();
  suite[1] = 2;
  assert.equal(openInboxEntry(keys.secretKey, suite), null);
  assert.equal(openInboxEntry(keys.secretKey, entry.subarray(0, 191)), null);
  // Readers ignore the padding.
  const padded = entry.slice();
  padded[150] = 0xff;
  sameCoin(openInboxEntry(keys.secretKey, padded), coin);
});
