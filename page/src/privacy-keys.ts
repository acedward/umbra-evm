// The account's X25519 key pair, derived from the wallet's privacy-key signature.
//
// The page asks MetaMask for the privacy-key request (Passport's blind request) twice with `personal_sign`. Passport
// derives the account's blind from the canonical form of that signature, r || s with a low s:
//
//   blind        = SHA-256(pad32("midnight:account:blind:evm:v1") || r || s)
//
// and the page derives the account's X25519 secret from the same signature under its own tag:
//
//   x25519 secret = SHA-256(pad32("umbra-evm:passport:x25519:v1") || r || s)
//
// so the same wallet always gets the same key and no third signature is asked for. Neither value can be computed
// from the other. X25519 clamps the secret when it uses it (RFC 7748). The public key is the account's `enc_key`:
// deposits seal their inbox entries to it. The secret opens those entries and is the viewing key the page shares with
// UmbraDB; it cannot authorise a spend.

import { x25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { padTag } from '../vendor/passport/src/wallet/descriptors.js';
import type { EncKeyPair } from '../vendor/passport/src/wallet/inbox.js';

export const X25519_TAG = 'umbra-evm:passport:x25519:v1';

/** The X25519 key pair of the account whose blind comes from `canonical` (64 bytes, r || s, low s). */
export function encKeyPairFromSignature(canonical: Uint8Array): EncKeyPair {
  if (canonical.length !== 64) throw new Error('privacy keys: a canonical signature is 64 bytes');
  const input = new Uint8Array(96);
  input.set(padTag(X25519_TAG), 0);
  input.set(canonical, 32);
  const secretKey = sha256(input);
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}
