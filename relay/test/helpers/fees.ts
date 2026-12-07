// The fee checks the localnet suites share, computed apart from the relay's code: the fee the policy should declare,
// what a finalized transaction's DUST spends declare, and the proof-erased fee the wallet SDK estimates.

import * as ledger from '@midnightntwrk/ledger-v9';

import { SPECK_PER_DUST } from './indexer.ts';

export const DEFAULT_FLOOR_SPECKS = 20n * SPECK_PER_DUST;

/** max(floor, ⌈m × estimate⌉), with `milli` the multiplier in thousandths. */
export function expectedFee(floorSpecks: bigint, milli: number, estimateSpecks: bigint): bigint {
  const scaled = (estimateSpecks * BigInt(milli) + 999n) / 1000n;
  return scaled > floorSpecks ? scaled : floorSpecks;
}

/** What a finalized transaction's DUST spends declare: the sum of their `vFee`. */
export function declaredIn(bytes: Uint8Array): bigint {
  const tx = ledger.Transaction.deserialize('signature', 'proof', 'binding', bytes);
  let sum = 0n;
  for (const intent of tx.intents?.values() ?? []) for (const spend of intent.dustActions?.spends ?? []) sum += spend.vFee;
  return sum;
}

/** The fee of a finalized transaction with its proofs erased, at the given ledger parameters (hex): how the wallet
 *  SDK prices a transaction. */
export function erasedFee(bytes: Uint8Array, parametersHex: string): bigint {
  const tx = ledger.Transaction.deserialize('signature', 'proof', 'binding', bytes);
  return tx.eraseProofs().fees(ledger.LedgerParameters.deserialize(Buffer.from(parametersHex, 'hex')));
}

/** Checks a declared fee against the policy for the balanced transaction's own fee: at least max(floor, ⌈m × fee⌉),
 *  and above it by at most 0.1 % (the fee can move by about 0.00001 DUST between two balances). Returns the excess. */
export function checkDeclared(declaredSpecks: bigint, floorSpecks: bigint, milli: number, feeSpecks: bigint): bigint {
  const expected = expectedFee(floorSpecks, milli, feeSpecks);
  const excess = declaredSpecks - expected;
  if (excess < 0n || excess > expected / 1000n) {
    throw new Error(`declared ${declaredSpecks} specks; the policy's fee for a fee of ${feeSpecks} at m = ${milli / 1000} is ${expected}`);
  }
  return excess;
}
