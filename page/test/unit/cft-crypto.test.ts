// The page's confidential-token reading against compact-runtime's own builtins: the hashes, the points, a balance
// built as ElGamal.encrypt builds it and a memo built as EcdhMask.encrypt builds it. With CFT_CLIENT_DIR set (the
// cft-client build), the amounts are also compared with cft-client's own reader on the same state.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

import {
  CompactTypeBytes,
  CompactTypeJubjubPoint,
  CompactTypeVector,
  degradeToTransient as rtDegrade,
  ecAdd,
  ecMul,
  ecMulGenerator,
  persistentHash,
  type JubjubPoint,
} from '@midnight-ntwrk/compact-runtime';

import {
  CREDIT_MEMO_DOMAIN,
  accountWithKey,
  decryptMemo,
  decryptToPoint,
  degradeToTransient,
  discreteLog,
  hashPoint,
  pad32,
  publicKeyOf,
  readAmounts,
  scalarOf,
  scalarToBytes,
  type CftLedgerView,
  type Ciphertext,
  type Memo,
} from '../../src/cft/crypto.ts';
import { accountIdOf, secretsFromSignature, viewingKeyOf } from '../../src/cft/keys.ts';
import { bytesToHex } from '../../vendor/passport/src/wallet/hex.js';

const FIELD = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;
const vec = (n: number) => new CompactTypeVector(n, new CompactTypeBytes(32));
const random32 = () => globalThis.crypto.getRandomValues(new Uint8Array(32));
/** A scalar as ElGamal.expandRandomness makes one. */
const randomScalar = () => rtDegrade(random32());
const same = (a: { x: bigint; y: bigint }, b: { x: bigint; y: bigint }) => a.x === b.x && a.y === b.y;

/** `ElGamal.encrypt(pk, v, r)` with compact-runtime's builtins. */
function encrypt(pk: JubjubPoint, v: bigint, r = randomScalar()): Ciphertext {
  return { c1: ecMulGenerator(r), c2: ecAdd(ecMul(pk, r), ecMulGenerator(v)) };
}

/** `EcdhMask.encrypt(pk, v, e, domain)` with compact-runtime's builtins. */
function memoTo(pk: JubjubPoint, v: bigint, domain = CREDIT_MEMO_DOMAIN): Memo {
  const e = randomScalar();
  const shared = ecMul(pk, e);
  const mask = rtDegrade(persistentHash(vec(2), [persistentHash(CompactTypeJubjubPoint, shared), domain]));
  return { ephemeralPk: ecMulGenerator(e), ct: (v + mask) % FIELD };
}

test('hashes and points equal compact-runtime: secretToScalar, derivePk, computeAccountId, persistentHash of a point', () => {
  for (let i = 0; i < 3; i++) {
    const ek = random32();
    const s = scalarOf(ek);
    assert.equal(s, rtDegrade(persistentHash(vec(2), [pad32('ElGamal:secretToScalar'), ek])));
    assert.ok(same(publicKeyOf(s), ecMulGenerator(s)));
    const sk = random32();
    assert.equal(accountIdOf(sk), bytesToHex(persistentHash(vec(1), [sk])));
    const p = ecMulGenerator(randomScalar());
    assert.equal(bytesToHex(hashPoint(p)), bytesToHex(persistentHash(CompactTypeJubjubPoint, p)));
    const h = random32();
    assert.equal(degradeToTransient(h), rtDegrade(h));
    assert.equal(viewingKeyOf(ek), bytesToHex(scalarToBytes(s)));
  }
});

test('a balance encrypted as ElGamal.encrypt does decrypts to its value; past 2^32 the search gives up', () => {
  const s = scalarOf(random32());
  const pk = ecMulGenerator(s);
  for (const v of [0n, 1n, 2_500n, 97_500n, 100_000n, 1n << 20n, (1n << 32n) - 1n]) {
    assert.equal(discreteLog(decryptToPoint(encrypt(pk, v), s)), v, `value ${v}`);
  }
  const big = 5_000_000_000n;
  assert.equal(discreteLog(decryptToPoint(encrypt(pk, big), s)), null);
  assert.equal(discreteLog(decryptToPoint(encrypt(pk, big), s), [7n, big]), big, 'a candidate past the bound is found');
  // encryptZero (register, sweep): both points the identity.
  assert.equal(discreteLog(decryptToPoint({ c1: { x: 0n, y: 1n }, c2: { x: 0n, y: 1n } }, s)), 0n);
  // Under another key the plaintext point is unrelated: no small value.
  assert.equal(discreteLog(decryptToPoint(encrypt(pk, 42n), scalarOf(random32())), [42n], 1n << 20n), null);
});

test('a memo built as EcdhMask.encrypt opens with the scalar, and not with another', () => {
  const s = scalarOf(random32());
  const pk = ecMulGenerator(s);
  for (const v of [1n, 2_500n, 100_000n, (1n << 128n) - 1n]) assert.equal(decryptMemo(memoTo(pk, v), s), v);
  assert.equal(decryptMemo(memoTo(pk, 9n), scalarOf(random32())), null);
  assert.equal(decryptMemo(memoTo(pk, 9n, pad32('another domain')), s), null);
});

/** A ledger view as the compiled contract's `ledger()` presents it, over plain maps keyed by account hex. */
function ledgerView(state: {
  keys: [string, JubjubPoint][];
  balances: Map<string, Ciphertext>;
  pending: Map<string, Ciphertext>;
  memos: Map<string, Memo[]>;
}): CftLedgerView {
  const hexOf = (k: Uint8Array) => bytesToHex(k);
  const map = <T>(m: Map<string, T>) => ({ member: (k: Uint8Array) => m.has(hexOf(k)), lookup: (k: Uint8Array) => m.get(hexOf(k))! });
  return {
    CFT__encryptionKeys: state.keys.map(([id, pk]) => [Uint8Array.from(Buffer.from(id, 'hex')), pk] as [Uint8Array, JubjubPoint]),
    CFT__balances: map(state.balances),
    CFT__pending: map(state.pending),
    CFT__memos: map(state.memos),
  };
}

// Story 3's end state: A minted 100,000 to itself, claimed it and sent 2,500 to B, which has not claimed yet.
function storyState() {
  const a = { sk: random32(), ek: random32() };
  const b = { sk: random32(), ek: random32() };
  const [sa, sb] = [scalarOf(a.ek), scalarOf(b.ek)];
  const [pka, pkb] = [ecMulGenerator(sa), ecMulGenerator(sb)];
  const [ida, idb] = [accountIdOf(a.sk), accountIdOf(b.sk)];
  const state = {
    keys: [[ida, pka], [idb, pkb]] as [string, JubjubPoint][],
    balances: new Map([[ida, encrypt(pka, 97_500n)], [idb, encrypt(pkb, 0n)]]),
    pending: new Map([[ida, encrypt(pka, 0n)], [idb, encrypt(pkb, 2_500n)]]),
    memos: new Map([[ida, [memoTo(pka, 100_000n)]], [idb, [memoTo(pkb, 2_500n)]]]),
  };
  return { a, b, sa, sb, ida, idb, state };
}

test('story 3 end state: A reads 97,500 spendable, B reads 2,500 incoming, each found by its key', () => {
  const { sa, sb, ida, idb, state } = storyState();
  const l = ledgerView(state);
  const accountA = accountWithKey(l, sa)!;
  assert.equal(bytesToHex(accountA), ida);
  const amountsA = readAmounts(l, accountA, sa);
  assert.deepEqual([amountsA.spendable, amountsA.pending, amountsA.credits], [97_500n, 0n, [100_000n]]);
  const accountB = accountWithKey(l, sb)!;
  assert.equal(bytesToHex(accountB), idb);
  const amountsB = readAmounts(l, accountB, sb);
  assert.deepEqual([amountsB.spendable, amountsB.pending, amountsB.credits], [0n, 2_500n, [2_500n]]);
  assert.equal(accountWithKey(l, scalarOf(random32())), undefined, 'an unregistered key finds no account');
});

test('secrets from the token-key signature: deterministic, under separate tags', () => {
  const canonical = new Uint8Array([...random32(), ...random32()]);
  const one = secretsFromSignature(canonical);
  const two = secretsFromSignature(Uint8Array.from(canonical));
  assert.equal(bytesToHex(one.sk), bytesToHex(two.sk));
  assert.equal(bytesToHex(one.ek), bytesToHex(two.ek));
  assert.notEqual(bytesToHex(one.sk), bytesToHex(one.ek));
  assert.throws(() => secretsFromSignature(new Uint8Array(65)));
});

const CFT_CLIENT = process.env.CFT_CLIENT_DIR?.trim();
const oracle = CFT_CLIENT && existsSync(join(CFT_CLIENT, 'src', 'oz-cft', 'index.ts')) ? CFT_CLIENT : undefined;

test('the same state read by cft-client\'s own reader gives the same accounts and amounts', { skip: !oracle && 'set CFT_CLIENT_DIR to the cft-client build' }, async () => {
  const oz = await import(pathToFileURL(join(oracle!, 'src', 'oz-cft', 'index.ts')).href);
  const { pointOf } = await import(pathToFileURL(join(oracle!, 'src', 'oz-cft', 'jubjub.ts')).href);
  const { sa, sb, ida, idb, state } = storyState();
  const ct = (c: Ciphertext) => ({ c1: pointOf(c.c1), c2: pointOf(c.c2) });
  const theirs = {
    balances: new Map([...state.balances].map(([k, v]) => [k, ct(v)])),
    pending: new Map([...state.pending].map(([k, v]) => [k, ct(v)])),
    encryptionKeys: new Map(state.keys.map(([k, pk]) => [k, pointOf(pk)])),
    memos: new Map([...state.memos].map(([k, ms]) => [k, ms.map((m) => ({ ephemeralPk: pointOf(m.ephemeralPk), ct: m.ct }))])),
    escrow: new Map(),
    escrowSpendEpochs: new Map(),
    creditEpochs: new Map(),
    initialized: true,
    name: 'T',
    symbol: 'TT',
    decimals: 0,
  };
  const l = ledgerView(state);
  for (const [s, id] of [[sa, ida], [sb, idb]] as const) {
    const h = oz.holdingsOf(theirs, s);
    const mine = readAmounts(l, accountWithKey(l, s)!, s);
    assert.equal(h.account, id);
    assert.deepEqual([h.spendable, h.pending, h.credits], [mine.spendable, mine.pending, mine.credits]);
  }
});
