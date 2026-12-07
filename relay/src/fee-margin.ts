// The fee margin the relay balances with. The wallet SDK's `feeBlocksMargin` is an exponent: the DUST spend declares
// the fee at the price after that many blocks of the largest price rise the ledger allows per block, and a spend pays
// all that it declares. By default the relay takes as many blocks as keep that rise within FEE_TARGET_FACTOR of the
// current fee, and never more than FEE_BLOCKS_MARGIN_MAX blocks. The rise per block comes from the ledger parameters
// of the indexer's latest block, which are the parameters the wallet SDK prices the spend with.

import { setTimeout as delay } from 'node:timers/promises';

/** The largest multiple of the current fee that a default margin may declare. */
export const FEE_TARGET_FACTOR = 1.8;
/** The most blocks of margin, for the default and for `RELAY_FEE_BLOCKS_MARGIN`. */
export const FEE_BLOCKS_MARGIN_MAX = 20;

export interface FeeMargin {
  /** The margin in blocks: the facade's `feeBlocksMargin`. */
  blocks: number;
  /** The fee a DUST spend declares, as a multiple of the fee at the current price: `maxPriceAdjustment ** blocks`. */
  factor: number;
  /** The ledger's largest price rise per block, as a factor (1.046 is a rise of 4.6 %). */
  maxPriceAdjustment: number;
  /** `ledger` when the margin follows from `maxPriceAdjustment`, else the setting that fixed it. */
  source: 'ledger' | 'RELAY_FEE_BLOCKS_MARGIN';
}

/** The margin for a largest price rise per block of `maxPriceAdjustment` (a factor of 1 or more), or the override. */
export function feeMargin(maxPriceAdjustment: number, override?: number): FeeMargin {
  if (!Number.isFinite(maxPriceAdjustment) || maxPriceAdjustment < 1) {
    throw new Error(`the largest price rise per block must be a factor of 1 or more, not ${maxPriceAdjustment}`);
  }
  if (override !== undefined && !(Number.isInteger(override) && override >= 0 && override <= FEE_BLOCKS_MARGIN_MAX)) {
    throw new Error(`the fee margin must be a whole number of blocks from 0 to ${FEE_BLOCKS_MARGIN_MAX}, not ${override}`);
  }
  // A ledger that allows no rise (factor 1) gives an infinite quotient, which the cap bounds.
  const blocks = override ?? Math.min(FEE_BLOCKS_MARGIN_MAX, Math.floor(Math.log(FEE_TARGET_FACTOR) / Math.log(maxPriceAdjustment)));
  return {
    blocks,
    factor: maxPriceAdjustment ** blocks,
    maxPriceAdjustment,
    source: override === undefined ? 'ledger' : 'RELAY_FEE_BLOCKS_MARGIN',
  };
}

const LATEST_BLOCK_PARAMETERS = '{ block { height protocolVersion ledgerParameters } }';

/** Reads the largest price rise per block from the ledger parameters of the indexer's latest block. Tries `attempts`
 *  times, then throws: the relay does not start on a margin it cannot derive. */
export async function readMaxPriceAdjustment(indexerHttpUrl: string, attempts = 3): Promise<{ maxPriceAdjustment: number; height: number }> {
  // Loaded here, so that the configuration (which takes FEE_BLOCKS_MARGIN_MAX from this file) does not load the ledger.
  const ledger = await import('@midnightntwrk/ledger-v9');
  let last: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(indexerHttpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: LATEST_BLOCK_PARAMETERS }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`the indexer answered HTTP ${res.status}`);
      const body = (await res.json()) as { data?: { block?: { height?: unknown; ledgerParameters?: unknown } | null } };
      const block = body.data?.block;
      const hex = typeof block?.ledgerParameters === 'string' ? block.ledgerParameters.replace(/^0x/, '') : '';
      if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) throw new Error("the indexer's latest block has no ledger parameters");
      const parameters = ledger.LedgerParameters.deserialize(Buffer.from(hex, 'hex'));
      return { maxPriceAdjustment: parameters.maxPriceAdjustment(), height: Number(block?.height) };
    } catch (e) {
      last = e;
      if (attempt < attempts) await delay(1_000 * attempt);
    }
  }
  throw last;
}
