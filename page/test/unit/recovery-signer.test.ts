// The browser patch of Passport's recovery and signer modules against the Node originals.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  guardianSecretFromPrf, newSessionNonce, openWrap, randomFieldElement, sealWrap, WRAP_SIZE,
} from '../../vendor/passport/src/wallet/recovery.js';
import { originHash, randomJubjubScalar, randomSecp256k1Scalar } from '../../vendor/passport/src/wallet/signer.js';
import { hex, unhex, upstream } from './upstream.js';

const recoverySecret = Uint8Array.from({ length: 32 }, (_, i) => 0x30 + i);
const account = Uint8Array.from({ length: 32 }, (_, i) => 0x70 + i);
const encSecret = Uint8Array.from({ length: 32 }, (_, i) => 0xc0 + i);
// Sealed by the Node original with the three values above.
const WRAP = '0101b04987642433fb9270d06c163d83eeae2d60c8d99e28b66c481fcddda91e44c452e2af1e1b08bae6a1b1c5052b23f27752a71849fe4fdedded7ac1390000';

test('opens the wrap the Node original sealed; both open what the other seals', async () => {
  assert.equal(hex(openWrap(recoverySecret, account, unhex(WRAP))!), hex(encSecret));
  const node = await upstream('recovery');
  const wrap = sealWrap(recoverySecret, account, encSecret);
  assert.equal(wrap.length, WRAP_SIZE);
  assert.equal(hex(node.openWrap(recoverySecret, account, wrap)), hex(encSecret));
  assert.equal(hex(openWrap(recoverySecret, account, node.sealWrap(recoverySecret, account, encSecret))!), hex(encSecret));
});

test('a wrong key or a flipped byte does not open', () => {
  const wrap = sealWrap(recoverySecret, account, encSecret);
  assert.equal(openWrap(recoverySecret, encSecret, wrap), null);
  for (const at of [3, 20, 50]) {
    const bad = wrap.slice();
    bad[at] ^= 1;
    assert.equal(openWrap(recoverySecret, account, bad), null);
  }
});

test('SHA-512 derivations agree with the Node original', async () => {
  const node = await upstream('recovery');
  const prf = new Uint8Array(32).fill(7);
  assert.equal(guardianSecretFromPrf(prf), node.guardianSecretFromPrf(prf));
  assert.equal(guardianSecretFromPrf(prf), 49736645120480177695115110457399186817211980953925621204451806269199041917893n);
});

test('origin hashes agree with the Node original', async () => {
  const node = await upstream('signer');
  for (const id of ['umbra-evm', 'https://example.org', 'ünïcödé']) {
    assert.equal(hex(originHash(id)), hex(node.originHash(id)));
  }
});

test('random values come from the platform generator and differ', () => {
  assert.notEqual(randomFieldElement(), randomFieldElement());
  assert.notEqual(hex(newSessionNonce()), hex(newSessionNonce()));
  assert.equal(newSessionNonce().length, 32);
  assert.notEqual(randomJubjubScalar(), randomJubjubScalar());
  assert.notEqual(randomSecp256k1Scalar(), randomSecp256k1Scalar());
});
