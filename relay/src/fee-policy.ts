// The fee every DUST spend of the relay declares: max(floor, m × estimate), where `estimate` is the wallet SDK's fee
// for the transaction with the relay's DUST spend at the latest block's price (no margin), and `m` starts at the
// configured multiplier. When the node refuses a submission for its fee, the relay balances the same proved input
// again with `m` doubled, capped at the configured cap: 1.8 → 3.6 → 7.2 → 10 by default, at most three retries.
//
// Multipliers are kept in thousandths (1.8 = 1800), so the arithmetic on specks stays exact.

export const SPECK_PER_DUST = 10n ** 15n;
/** The largest multiplier any setting may reach: 10 times the estimate. */
export const MULTIPLIER_MAX_MILLI = 10_000;
/** At most this many re-balanced submissions follow a refusal for the fee. */
export const MAX_FEE_RETRIES = 3;

export interface FeePolicy {
  /** The least fee a DUST spend declares, in specks. */
  floorSpecks: bigint;
  /** The multiplier of the first balance, in thousandths. */
  startMilli: number;
  /** The largest multiplier, in thousandths. */
  capMilli: number;
}

export const DEFAULT_FEE_POLICY: FeePolicy = { floorSpecks: 20n * SPECK_PER_DUST, startMilli: 1_800, capMilli: 10_000 };

/** The fee to declare for `estimateSpecks` at multiplier `milli`: max(floor, ⌈m × estimate⌉). */
export function declaredFee(policy: FeePolicy, estimateSpecks: bigint, milli: number): bigint {
  const scaled = (estimateSpecks * BigInt(milli) + 999n) / 1000n;
  return scaled > policy.floorSpecks ? scaled : policy.floorSpecks;
}

/** Whether a balance that declares `declaredSpecks` for a transaction whose own fee is `feeSpecks` meets the policy at
 *  multiplier `milli`: at least max(floor, ⌈m × fee⌉). A little more is kept; less is balanced again. */
export function declaresEnough(policy: FeePolicy, declaredSpecks: bigint, feeSpecks: bigint, milli: number): boolean {
  return declaredSpecks >= declaredFee(policy, feeSpecks, milli);
}

/** Every multiplier the relay uses for one transaction, in order: the start, then doubled up to the cap; at most
 *  1 + MAX_FEE_RETRIES of them. */
export function feeSteps(policy: FeePolicy): number[] {
  const steps = [policy.startMilli];
  while (steps.length <= MAX_FEE_RETRIES && steps.at(-1)! < policy.capMilli) {
    steps.push(Math.min(policy.capMilli, steps.at(-1)! * 2));
  }
  return steps;
}

/** The multipliers left for a transaction balanced at `milli`. */
export function retriesAfter(policy: FeePolicy, milli: number): number[] {
  return feeSteps(policy).filter((s) => s > milli);
}

export function dustText(specks: bigint): string {
  const sign = specks < 0n ? '-' : '';
  const abs = specks < 0n ? -specks : specks;
  const whole = abs / SPECK_PER_DUST;
  const frac = (abs % SPECK_PER_DUST).toString().padStart(15, '0').replace(/0+$/, '');
  return `${sign}${frac === '' ? whole.toString() : `${whole}.${frac}`}`;
}

/** What `/status` reports of the policy. */
export function policyStatus(policy: FeePolicy) {
  return {
    floorDust: dustText(policy.floorSpecks),
    floorSpecks: policy.floorSpecks.toString(),
    multiplier: policy.startMilli / 1000,
    multiplierCap: policy.capMilli / 1000,
    steps: feeSteps(policy).map((s) => s / 1000),
  };
}

/** The node's code for a transaction whose balance check fails (ledger `BalanceCheckOverspend`): a DUST spend that
 *  declares less than the fee, or an overspend of another token. */
export const OVERSPEND_CUSTOM_ERROR = 138;

/** What the relay reads of a refused transaction to tell a short fee from another overspend. */
export interface ImbalanceSource {
  readonly intents: ReadonlyMap<number, unknown> | undefined;
  imbalances(segment: number, fees?: bigint): Iterable<readonly [{ readonly tag: string }, bigint]>;
}

/** True when some token other than DUST is overspent in some segment, or when that cannot be read. */
function otherTokenOverspent(tx: ImbalanceSource): boolean {
  try {
    for (const segment of [0, ...(tx.intents?.keys() ?? [])]) {
      for (const [tokenType, value] of tx.imbalances(segment)) {
        if (tokenType.tag !== 'dust' && value < 0n) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * A refusal for the fee only: the node's transaction pool refused it (JSON-RPC 1010) with the balance check's custom
 * error, and no token other than DUST is overspent in the transaction, so the short balance is the DUST the spend
 * declared against the fee.
 */
export function isFeeRefusal(refusal: { code?: number; message: string; data?: string } | undefined, tx: ImbalanceSource): boolean {
  if (refusal?.code !== 1010) return false;
  const custom = new RegExp(`Custom error: ${OVERSPEND_CUSTOM_ERROR}(?!\\d)`);
  if (!custom.test(refusal.data ?? '') && !custom.test(refusal.message)) return false;
  return !otherTokenOverspent(tx);
}

/** A submission that ended refused: the last refusal, and every submission refused for its fee on the way (the last
 *  one too, when that is what it was). */
export class SubmissionRefused<T> extends Error {
  override readonly name = 'SubmissionRefused';
  readonly refusal: unknown;
  readonly refusedForFee: { tx: T; error: unknown }[];
  constructor(refusal: unknown, refusedForFee: { tx: T; error: unknown }[]) {
    super('the node refused the transaction');
    this.refusal = refusal;
    this.refusedForFee = refusedForFee;
  }
}

/**
 * Submits `first`; after a refusal for the fee, gets the same input balanced again at the next of `retries` (the
 * multipliers left, in thousandths) and submits that, until one is accepted or none is left. Any other refusal ends it
 * at once. A failure of `rebalance` ends it with that failure.
 */
export async function submitWithFeeFallback<T>(o: {
  first: T;
  retries: readonly number[];
  submit: (tx: T) => Promise<string>;
  isFeeRefusal: (error: unknown, tx: T) => boolean;
  rebalance: (multiplierMilli: number) => Promise<T>;
  onFeeRefusal?: (tx: T, error: unknown, retriesLeft: number) => void;
}): Promise<{ txId: string; accepted: T; refusedForFee: { tx: T; error: unknown }[] }> {
  const refusedForFee: { tx: T; error: unknown }[] = [];
  let tx = o.first;
  for (let i = 0; ; i++) {
    try {
      return { txId: await o.submit(tx), accepted: tx, refusedForFee };
    } catch (error) {
      if (!o.isFeeRefusal(error, tx)) throw new SubmissionRefused(error, refusedForFee);
      refusedForFee.push({ tx, error });
      const left = o.retries.length - i;
      o.onFeeRefusal?.(tx, error, left);
      if (left <= 0) throw new SubmissionRefused(error, refusedForFee);
      tx = await o.rebalance(o.retries[i]!);
    }
  }
}
