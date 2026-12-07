// InboxEntry v1 — the fixed 192-byte encrypted coin-description container of
// MIP-0012 §6.4.
//
//   | offset | length | field                                     |
//   |--------|--------|-------------------------------------------|
//   | 0      | 1      | version = 0x01                            |
//   | 1      | 1      | suite   = 0x01 (X25519+HKDF-SHA256+GCM)   |
//   | 2      | 32     | ephemeral X25519 public key               |
//   | 34     | 12     | AEAD nonce                                |
//   | 46     | 16     | AEAD tag                                  |
//   | 62     | 80     | ciphertext                                |
//   | 142    | 50     | zero padding                              |
//
// Plaintext (80 bytes): coin nonce (32) ‖ color (32) ‖ value as unsigned
// 128-bit big-endian (16). AEAD key = HKDF-SHA256(ikm = X25519(eph_sk,
// enc_key), salt = empty, info = "midnight:custody:inbox:v1", L = 32); the
// AEAD associated data is the first two container bytes (version ‖ suite).
// Writers MUST zero the padding; readers MUST ignore it, and MUST skip
// entries with an unknown version or suite rather than error (§6.4), and
// skip entries that fail authentication (§6.5 inbox walk).
//
// All entry cryptography is client-side: the contract stores the container
// as opaque Bytes<192> and never encrypts, decrypts, or inspects it.

import { gcm } from '@noble/ciphers/aes.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const ENTRY_SIZE = 192;
export const ENTRY_VERSION = 0x01;
export const ENTRY_SUITE = 0x01;
const PLAINTEXT_SIZE = 80;
const HKDF_INFO = new TextEncoder().encode('midnight:custody:inbox:v1');

// ── X25519 key handling ─────────────────────────────────────────────────────

export interface EncKeyPair {
  publicKey: Uint8Array;  // raw 32 bytes — what the contract advertises as enc_key
  secretKey: Uint8Array;  // raw 32 bytes — the viewing capability (MIP-0012 R9)
}

export function generateEncKeyPair(): EncKeyPair {
  const secretKey = x25519.utils.randomSecretKey();
  return { publicKey: x25519.getPublicKey(secretKey), secretKey };
}

function deriveAeadKey(ikm: Uint8Array): Uint8Array {
  // RFC 5869 with an empty salt (the RFC default) and L = 32.
  return hkdf(sha256, ikm, new Uint8Array(0), HKDF_INFO, 32);
}

// ── Coin plaintext codec ────────────────────────────────────────────────────

export interface PlainCoin {
  nonce: Uint8Array;
  color: Uint8Array;
  value: bigint;
}

function encodeCoin(coin: PlainCoin): Uint8Array {
  const out = new Uint8Array(PLAINTEXT_SIZE);
  out.set(coin.nonce.subarray(0, 32), 0);
  out.set(coin.color.subarray(0, 32), 32);
  let v = coin.value;
  for (let i = 15; i >= 0; i--) {
    out[64 + i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function decodeCoin(buf: Uint8Array): PlainCoin {
  let value = 0n;
  for (let i = 0; i < 16; i++) value = (value << 8n) | BigInt(buf[64 + i]);
  return {
    nonce: buf.slice(0, 32),
    color: buf.slice(32, 64),
    value,
  };
}

function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

// ── Sealed entry ────────────────────────────────────────────────────────────

export function sealInboxEntry(recipientEncKey: Uint8Array, coin: PlainCoin): Uint8Array {
  const eph = generateEncKeyPair();
  const key = deriveAeadKey(x25519.getSharedSecret(eph.secretKey, recipientEncKey));
  const nonce = randomBytes(12);
  const ad = new Uint8Array([ENTRY_VERSION, ENTRY_SUITE]);
  // noble's AES-256-GCM returns the ciphertext followed by the 16-byte tag.
  const sealed = gcm(key, nonce, ad).encrypt(encodeCoin(coin));

  const entry = new Uint8Array(ENTRY_SIZE); // trailing padding stays zero
  entry[0] = ENTRY_VERSION;
  entry[1] = ENTRY_SUITE;
  entry.set(eph.publicKey, 2);
  entry.set(nonce, 34);
  entry.set(sealed.subarray(PLAINTEXT_SIZE), 46);
  entry.set(sealed.subarray(0, PLAINTEXT_SIZE), 62);
  return entry;
}

/**
 * Open an entry with the account encryption secret. Returns the coin, or
 * null when the entry must be skipped (unknown version or suite, wrong
 * length, or failed authentication) — the §6.5 walk treats those entries as
 * absent, never as errors.
 */
export function openInboxEntry(encSecretKey: Uint8Array, entry: Uint8Array): PlainCoin | null {
  if (entry.length !== ENTRY_SIZE) return null;
  if (entry[0] !== ENTRY_VERSION || entry[1] !== ENTRY_SUITE) return null;
  try {
    const ephPub = entry.slice(2, 34);
    const nonce = entry.slice(34, 46);
    const sealed = new Uint8Array(PLAINTEXT_SIZE + 16);
    sealed.set(entry.subarray(62, 62 + PLAINTEXT_SIZE), 0);
    sealed.set(entry.subarray(46, 62), PLAINTEXT_SIZE);
    const key = deriveAeadKey(x25519.getSharedSecret(encSecretKey, ephPub));
    const pt = gcm(key, nonce, entry.slice(0, 2)).decrypt(sealed);
    return decodeCoin(pt);
  } catch {
    return null; // authentication failure — not our entry, or poisoned (S3)
  }
}
