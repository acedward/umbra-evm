// How the page reads a confidential token account: OpenZeppelin ConfidentialFungibleToken's ElGamal
// (crypto/ElGamal.compact) and EcdhMask (crypto/EcdhMask.compact) over Jubjub, with the account's scalar.
//
//   s        = degradeToTransient(persistentHash([pad(32, "ElGamal:secretToScalar"), ek]))     secretToScalar
//   pk       = s·G                                                                             derivePk, stored at register
//   balance  (c1, c2) with c2 − s·c1 = v·G                                                     exponential ElGamal
//   memo     (R, ct) with v = ct − degradeToTransient(persistentHash([persistentHash(s·R), domain]))   EcdhMask
//
// A memo gives its value directly. A balance gives v·G, and v takes a discrete-log search: candidates first (the last
// known amount, sums of the memos), then baby-step giant-step below 2^32.
//
// For these values Compact's hashes are plain SHA-256: persistentHash of Vector<n, Bytes<32>> hashes the concatenation,
// of a JubjubPoint the 64 bytes x || y (32 bytes little-endian each), and degradeToTransient reads the first 31 bytes
// of a hash as a little-endian field element. The points use @noble/curves' Jubjub (the same curve) with Midnight's
// generator; compact-runtime's own `ecAdd` costs a WASM call each (about 1.5 ms), too slow for the search. The unit
// tests compare every step with compact-runtime's builtins.

import { jubjub } from '@noble/curves/misc.js';
import { sha256 } from '@noble/hashes/sha2.js';

type Point = ReturnType<typeof jubjub.Point.fromAffine>;

export interface Affine {
  x: bigint;
  y: bigint;
}

export interface Ciphertext {
  c1: Affine;
  c2: Affine;
}

export interface Memo {
  ephemeralPk: Affine;
  ct: bigint;
}

const Fp = jubjub.Point.Fp;
/** Midnight's `ecMulGenerator(1)`. */
const GENERATOR = jubjub.Point.fromAffine({
  x: 0x3ea5c4673a121ca35ed37ee3b172f5ee04315c657fbe375f512dfea318d56fe5n,
  y: 0x57137b83ea6edb4f78f7d30d3f616cb3b9aa6e8e40808413c10cea38d50c55cbn,
});
const IDENTITY = jubjub.Point.ZERO;

/** `pad(32, text)`. */
export function pad32(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > 32) throw new RangeError(`"${text}" is longer than 32 bytes`);
  const out = new Uint8Array(32);
  out.set(bytes);
  return out;
}

const SECRET_TO_SCALAR = pad32('ElGamal:secretToScalar');
/** The domain of the memo `_credit` writes for each mint and incoming transfer. */
export const CREDIT_MEMO_DOMAIN = pad32('OZ_CFT_ecdh_memo_v1');

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** A field element or scalar as 32 bytes little-endian. */
export function scalarToBytes(v: bigint): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 0, x = v; i < 32; i++, x >>= 8n) out[i] = Number(x & 0xffn);
  return out;
}

function fromLittleEndian(bytes: Uint8Array): bigint {
  let v = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]!);
  return v;
}

/** `degradeToTransient(hash)`. */
export const degradeToTransient = (hash: Uint8Array): bigint => fromLittleEndian(hash.subarray(0, 31));

/** `persistentHash<JubjubPoint>(p)`. */
export const hashPoint = (p: Affine): Uint8Array => sha256(concat(scalarToBytes(p.x), scalarToBytes(p.y)));

/** `ElGamal.secretToScalar(ek)`: the account's scalar, its viewing key. */
export function scalarOf(ek: Uint8Array): bigint {
  if (ek.length !== 32) throw new RangeError('an encryption secret is 32 bytes');
  return degradeToTransient(sha256(concat(SECRET_TO_SCALAR, ek)));
}

const pointOf = (a: Affine): Point => (a.x === 0n && a.y === 1n ? IDENTITY : jubjub.Point.fromAffine(a));
const sameAffine = (a: Affine, b: Affine): boolean => a.x === b.x && a.y === b.y;

/** `ElGamal.derivePk(ek)` from the scalar: s·G. */
export const publicKeyOf = (s: bigint): Affine => GENERATOR.multiply(s).toAffine();

/** v·G for the ciphertext of v: c2 − s·c1. */
export function decryptToPoint(ct: Ciphertext, s: bigint): Point {
  const c1 = pointOf(ct.c1);
  return pointOf(ct.c2).subtract(c1.is0() ? IDENTITY : c1.multiply(s));
}

/** A memo's value is a `Uint<128>`; a larger result means the memo is not to this key. */
const MEMO_LIMIT = 1n << 128n;

/** `EcdhMask.decrypt`: the memo's value, or null when it does not decrypt under `s`. */
export function decryptMemo(memo: Memo, s: bigint, domain: Uint8Array = CREDIT_MEMO_DOMAIN): bigint | null {
  const shared = pointOf(memo.ephemeralPk).multiply(s).toAffine();
  const mask = degradeToTransient(sha256(concat(hashPoint(shared), domain)));
  const value = Fp.sub(Fp.create(memo.ct), mask);
  return value < MEMO_LIMIT ? value : null;
}

/** The search covers [0, 2^32): a larger balance cannot be read, nor spent by the page. */
export const SEARCH_BOUND = 1n << 32n;
const BABY_STEPS = 1 << 16;
const CHUNK = 1024;

/** Affine x of each point, with one field inversion for the whole list. */
function affineXs(points: Point[]): bigint[] {
  const inverted = Fp.invertBatch(points.map((p) => (p as unknown as { Z: bigint }).Z));
  return points.map((p, i) => p.toAffine(inverted[i]).x);
}

/** j·G by affine x, for j in [0, 2^16): within the prime-order subgroup x tells the point apart. */
let babyTable: Map<bigint, number> | undefined;
function babySteps(): Map<bigint, number> {
  if (babyTable) return babyTable;
  const points: Point[] = [];
  let p = IDENTITY;
  for (let j = 0; j < BABY_STEPS; j++) {
    points.push(p);
    p = p.add(GENERATOR);
  }
  const table = new Map<bigint, number>();
  affineXs(points).forEach((x, j) => table.set(x, j));
  babyTable = table;
  return table;
}

/** The v ≥ 0 below `bound` with v·G = `target`: the candidates first, then baby-step giant-step; null if none. */
export function discreteLog(target: Point, candidates: Iterable<bigint> = [], bound: bigint = SEARCH_BOUND): bigint | null {
  for (const c of candidates) {
    if (c < 0n || c >= MEMO_LIMIT) continue;
    if (c === 0n ? target.is0() : GENERATOR.multiplyUnsafe(c).equals(target)) return c;
  }
  const table = babySteps();
  const m = BigInt(BABY_STEPS);
  const stride = GENERATOR.multiplyUnsafe(m).negate();
  const giants = (bound + m - 1n) / m;
  let current = target;
  for (let i = 0n; i < giants; ) {
    const chunk: Point[] = [];
    for (let k = 0; k < CHUNK && i + BigInt(k) < giants; k++) {
      chunk.push(current);
      current = current.add(stride);
    }
    const xs = affineXs(chunk);
    for (let k = 0; k < xs.length; k++) {
      const j = table.get(xs[k]!);
      if (j === undefined) continue;
      const v = (i + BigInt(k)) * m + BigInt(j);
      if (v < bound) return v;
    }
    i += BigInt(chunk.length);
  }
  return null;
}

/** The part of an UmbraCft token's ledger an account's amounts come from (the compiled contract's `ledger()` has it). */
export interface CftLedgerView {
  CFT__encryptionKeys: Iterable<[Uint8Array, Affine]>;
  CFT__balances: { member(key: Uint8Array): boolean; lookup(key: Uint8Array): Ciphertext };
  CFT__pending: { member(key: Uint8Array): boolean; lookup(key: Uint8Array): Ciphertext };
  CFT__memos: { member(key: Uint8Array): boolean; lookup(key: Uint8Array): Iterable<Memo> };
}

/** The account whose stored encryption key is s·G, or undefined when no account registered that key. */
export function accountWithKey(l: CftLedgerView, s: bigint): Uint8Array | undefined {
  const pk = publicKeyOf(s);
  for (const [account, key] of l.CFT__encryptionKeys) if (sameAffine(key, pk)) return account;
  return undefined;
}

export interface CftAmounts {
  /** `_balances`: what the account can spend; null when past the search. */
  spendable: bigint | null;
  /** `_pending`: credits not yet claimed (`sweep`); null when past the search. */
  pending: bigint | null;
  /** The account's credit memos that decrypt under `s`, newest first. */
  credits: bigint[];
  /** The ciphertext of the spendable amount: `transfer` proves its plaintext. */
  spendableCt: Ciphertext;
}

/** The most memo sums tried as candidates, so a long memo list cannot make a read slow. */
const MAX_MEMO_SUMS = 256;

function runningSums(values: bigint[]): bigint[] {
  const sums = [0n];
  for (const v of values.slice(0, MAX_MEMO_SUMS)) sums.push(sums.at(-1)! + v);
  return sums;
}

/**
 * The amounts of `account` read with `s`. The last known amounts are tried first; then sums of the newest memos for
 * the incoming amount (every credit since the last claim has a memo) and of the oldest memos for the spendable one
 * (an account that never sent holds what it claimed).
 */
export function readAmounts(l: CftLedgerView, account: Uint8Array, s: bigint, known: { spendable?: bigint; pending?: bigint } = {}): CftAmounts {
  const credits = l.CFT__memos.member(account)
    ? [...l.CFT__memos.lookup(account)].map((m) => decryptMemo(m, s)).filter((v): v is bigint => v !== null)
    : [];
  const zero: Ciphertext = { c1: { x: 0n, y: 1n }, c2: { x: 0n, y: 1n } };
  const pendingCt = l.CFT__pending.member(account) ? l.CFT__pending.lookup(account) : zero;
  const spendableCt = l.CFT__balances.member(account) ? l.CFT__balances.lookup(account) : zero;
  const hint = (v: bigint | undefined) => (v === undefined ? [] : [v]);
  return {
    pending: discreteLog(decryptToPoint(pendingCt, s), [...hint(known.pending), ...runningSums(credits)]),
    spendable: discreteLog(decryptToPoint(spendableCt, s), [...hint(known.spendable), ...runningSums([...credits].reverse())]),
    credits,
    spendableCt,
  };
}

/** A ciphertext as a map key (for `wit_PlaintextBalance`'s cache). */
export const ciphertextKey = (ct: Ciphertext): string => [ct.c1.x, ct.c1.y, ct.c2.x, ct.c2.y].map((v) => v.toString(16)).join(':');
