// What a finalized transaction's DUST spends declare as their fee.

import * as ledger from '@midnightntwrk/ledger-v9';

/** The sum of the `vFee` of a finalized transaction's DUST spends. */
export function declaredIn(bytes: Uint8Array): bigint {
  const tx = ledger.Transaction.deserialize('signature', 'proof', 'binding', bytes);
  let sum = 0n;
  for (const intent of tx.intents?.values() ?? []) for (const spend of intent.dustActions?.spends ?? []) sum += spend.vFee;
  return sum;
}
