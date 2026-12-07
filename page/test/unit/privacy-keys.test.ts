// The account's X25519 key pair from the privacy-key signature.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { x25519 } from '@noble/curves/ed25519.js';
import { encKeyPairFromSignature, X25519_TAG } from '../../src/privacy-keys.js';
import { deriveBlind } from '../../vendor/passport/src/wallet/blind.js';
import { openInboxEntry, sealInboxEntry } from '../../vendor/passport/src/wallet/inbox.js';
import { hex, unhex, upstream } from './upstream.js';

const canonical = Uint8Array.from({ length: 64 }, (_, i) => i + 1);
// The public key for `canonical` = 01 02 … 40: a change of the derivation changes every account's key.
const PINNED_PUBLIC_KEY = '9cec2e452532804fdcd48af157f04db65fd418096db00581e851e3656b6e5a7b';

test('noble X25519 meets RFC 7748 section 6.1', () => {
  const alice = unhex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
  const bobPublic = unhex('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f');
  assert.equal(hex(x25519.getPublicKey(alice)), '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a');
  assert.equal(hex(x25519.getSharedSecret(alice, bobPublic)), '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742');
});

test('the secret is SHA-256(pad32(tag) || r || s) and the derivation is fixed', () => {
  assert.equal(X25519_TAG, 'umbra-evm:passport:x25519:v1');
  const keys = encKeyPairFromSignature(canonical);
  const tag = new Uint8Array(32);
  tag.set(new TextEncoder().encode(X25519_TAG));
  assert.equal(hex(keys.secretKey), createHash('sha256').update(tag).update(canonical).digest('hex'));
  assert.equal(hex(keys.publicKey), hex(x25519.getPublicKey(keys.secretKey)));
  assert.equal(hex(keys.publicKey), PINNED_PUBLIC_KEY);
});

test('same signature, same keys; another signature, other keys; never the blind', () => {
  const a = encKeyPairFromSignature(canonical);
  const b = encKeyPairFromSignature(canonical.slice());
  assert.equal(hex(a.secretKey), hex(b.secretKey));
  const other = canonical.slice();
  other[63] ^= 1;
  assert.notEqual(hex(encKeyPairFromSignature(other).secretKey), hex(a.secretKey));
  assert.notEqual(hex(a.secretKey), hex(deriveBlind('evm_k256', canonical)));
  assert.throws(() => encKeyPairFromSignature(canonical.subarray(0, 63)));
});

test("entries sealed to the derived key open with Passport's Node original and with the page", async () => {
  const node = await upstream('inbox');
  const keys = encKeyPairFromSignature(canonical);
  const coin = { nonce: new Uint8Array(32).fill(3), color: new Uint8Array(32).fill(4), value: 5n };
  const fromNode = node.sealInboxEntry(keys.publicKey, coin);
  assert.equal(openInboxEntry(keys.secretKey, fromNode)?.value, 5n);
  assert.equal(node.openInboxEntry(keys.secretKey, sealInboxEntry(keys.publicKey, coin))?.value, 5n);
});
