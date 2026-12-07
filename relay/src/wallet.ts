// The relay's wallet: one wallet-sdk facade (wallet-sdk 2.0.1's set: facade 5.0.1, ledger-v9 1.0.2), built as
// Passport's contract/src/node/wallet.ts builds its funding wallet, plus a snapshot of the synced state on disk.
//
// Balancing follows Passport's balanceTx path (wallet.ts:223-239): adoptTransaction(bytes, 'Unbound') →
// balanceUnboundTransaction → signRecipe → finalizeRecipe, with one difference: only DUST is balanced. The relay adds
// and proves the DUST that pays the fee and never supplies coins. The DUST spend is proved by the relay's own proof
// server (the facade's provingServerUrl).
//
// The fee the DUST spend declares is max(floor, m × estimate) (fee-policy.ts). The wallet SDK declares the fee of the
// transaction at the latest block's price, times its `feeBlocksMargin` (an exponent in blocks), plus its
// `additionalFeeOverhead`; both are read from the facade's one `costParameters` object at each call. The relay keeps
// the margin at 0 and, for each transaction, sets the overhead to the declared fee minus the estimate. Every fee
// computation runs inside the server's one-at-a-time queue.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as Rx from 'rxjs';

import * as ledger from '@midnightntwrk/ledger-v9';
import { NoOpTransactionHistoryStorage } from '@midnightntwrk/wallet-sdk-abstractions';
import { MidnightBech32m } from '@midnightntwrk/wallet-sdk-address-format';
import { DustWallet } from '@midnightntwrk/wallet-sdk-dust-wallet';
import { coreStateOf } from '@midnightntwrk/wallet-sdk-dust-wallet/v2';
import { isAwaiting, WalletFacade, type FacadeState } from '@midnightntwrk/wallet-sdk-facade';
import { HDWallet, Roles } from '@midnightntwrk/wallet-sdk-hd';
import { ShieldedWallet } from '@midnightntwrk/wallet-sdk-shielded';
import { createKeystore, PublicKey, UnshieldedWallet } from '@midnightntwrk/wallet-sdk-unshielded-wallet';

import type { RelayConfig } from './config.ts';
import {
  declaredFee,
  declaresEnough,
  dustText,
  isFeeRefusal,
  retriesAfter,
  SubmissionRefused,
  submitWithFeeFallback,
  type FeePolicy,
} from './fee-policy.ts';
import { errorText, log, redact } from './log.ts';
import { nodeRefusal, refusalText, type NodeRefusal } from './node-refusal.ts';
import { scaleCompactHex } from './scale.ts';

const STATE_FILE = 'wallet-state.json';
const STATE_FORMAT = 'umbra-evm-relay-wallet-state';

/** A failure the HTTP layer maps to a status code; `message` and `fields` are safe to return to the caller. */
export class RelayError extends Error {
  override readonly name = 'RelayError';
  readonly status: number;
  readonly retryAfterSeconds: number | undefined;
  /** More fields of the answer's body, beside `error`. */
  readonly fields: Record<string, unknown> | undefined;
  constructor(status: number, message: string, retryAfterSeconds?: number, fields?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.fields = fields;
  }
}

type Stage = 'Unbound' | 'Finalized';

/** Reads bytes as a proved ledger-9 transaction of the given stage, or throws a 400. Pure: no wallet state is touched. */
export function parseTransaction(bytes: Uint8Array, stage: Stage): ledger.Transaction<ledger.SignatureEnabled, ledger.Proof, ledger.Bindingish> {
  try {
    return stage === 'Unbound'
      ? ledger.Transaction.deserialize('signature', 'proof', 'pre-binding', bytes)
      : ledger.Transaction.deserialize('signature', 'proof', 'binding', bytes);
  } catch {
    throw new RelayError(
      400,
      stage === 'Unbound'
        ? 'the bytes are not a proved, unbound ledger-9 transaction'
        : 'the bytes are not a finalized (proved and bound) ledger-9 transaction',
    );
  }
}

interface DustRoots {
  commitment: bigint | undefined;
  generation: bigint | undefined;
}

/** The SDK's sync position fields: shielded and DUST count indexer ledger events, unshielded counts transactions. */
const PROGRESS_FIELDS = ['appliedIndex', 'highestIndex', 'highestRelevantIndex', 'highestRelevantWalletIndex', 'appliedId', 'highestTransactionId'] as const;

interface WalletProgress {
  progress: Partial<Record<(typeof PROGRESS_FIELDS)[number], bigint>> & { isConnected: boolean; isStrictlyComplete(): boolean };
}

/** One wallet's sync position: the indexer event (or transaction) it has applied and the highest it knows of. */
function progressOf(w: WalletProgress): Record<string, string | boolean> {
  try {
    const p = w.progress;
    const out: Record<string, string | boolean> = {};
    for (const f of PROGRESS_FIELDS) if (typeof p[f] === 'bigint') out[f] = p[f].toString();
    out.connected = p.isConnected;
    out.complete = p.isStrictlyComplete();
    return out;
  } catch (e) {
    return { unreadable: errorText(e) };
  }
}

/** The TTL a balancing intent gets: the caller's, when it lies between 15 s and `txTtlMs` from now; otherwise
 *  `txTtlMs` from now (node 2.1 refuses longer windows, and one within ~10 s is already expired). */
export function ttlFor(asked: Date | undefined, txTtlMs: number, now = Date.now()): Date {
  if (asked && asked.getTime() >= now + 15_000 && asked.getTime() <= now + txTtlMs) return asked;
  return new Date(now + txTtlMs);
}

type AnyLedgerTransaction = ledger.Transaction<ledger.Signaturish, ledger.Proofish, ledger.Bindingish>;

/** The fee a transaction's DUST spends declare: the sum of their `vFee`. */
export function declaredFeeOf(tx: AnyLedgerTransaction): bigint {
  let sum = 0n;
  for (const intent of tx.intents?.values() ?? []) for (const spend of intent.dustActions?.spends ?? []) sum += spend.vFee;
  return sum;
}

function deriveRoleSeeds(seed: Uint8Array) {
  const hd = HDWallet.fromSeed(seed);
  if (hd.type !== 'seedOk') throw new Error('the relay seed is not a usable HD seed');
  const result = hd.hdWallet.selectAccount(0).selectRoles([Roles.Zswap, Roles.NightExternal, Roles.Dust]).deriveKeysAt(0);
  hd.hdWallet.clear();
  if (result.type !== 'keysDerived') throw new Error('key derivation failed');
  return result.keys;
}

interface Snapshot {
  format: typeof STATE_FORMAT;
  version: 1;
  networkId: string;
  coinPublicKey: string;
  savedAt: string;
  shielded: string;
  unshielded: string;
  dust: string;
}

export interface BalanceResult {
  finalized: Uint8Array;
  txHash: string;
  identifiers: string[];
  /** The TTL of the relay's balancing intent. */
  ttl: Date;
  /** The wallet SDK's fee for the transaction with the relay's DUST spend, at the price it was balanced at, no margin. */
  estimatedFeeSpecks: bigint;
  /** What the relay's DUST spend declares, and pays if the transaction is included: max(floor, ⌈m × estimate⌉). */
  declaredFeeSpecks: bigint;
  /** `m`, in thousandths. */
  multiplierMilli: number;
}

/** A balanced transaction, from its balancing until it is submitted or its TTL has passed: the proved input it was
 *  balanced from (to balance it again after a refusal for the fee) and the caller's TTL wish. */
interface Kept {
  unbound: Uint8Array;
  askedTtl: Date | undefined;
  balance: Omit<BalanceResult, 'finalized'>;
  timer: NodeJS.Timeout;
}

/** One submission the node refused for its fee. */
export interface FeeAttempt {
  txHash: string;
  feeMultiplier: number;
  declaredFeeSpecks: string;
  node: NodeRefusal;
}

export interface SubmitResult {
  txId: string;
  /** The transaction the node accepted: the one posted, or one balanced again after refusals for the fee. */
  txHash: string;
  /** How the relay balanced it, when this relay did. */
  balance: Omit<BalanceResult, 'finalized'> | undefined;
  declaredFeeSpecks: bigint;
  /** The submissions refused for their fee before this one. */
  feeAttempts: FeeAttempt[];
}

type Recipe = Awaited<ReturnType<WalletFacade['balanceUnboundTransaction']>>;

/** The fee the recipe's balancing transaction (unproven) declares. */
function declaredInRecipe(recipe: Recipe): bigint {
  const part = recipe.balancingTransaction;
  if (!part) return 0n;
  return declaredFeeOf(ledger.Transaction.deserialize('signature', 'pre-proof', 'pre-binding', part.serialize()));
}

function redactedRefusal(r: NodeRefusal): NodeRefusal {
  return { ...r, message: redact(r.message), ...(r.data === undefined ? {} : { data: redact(r.data) }) };
}

/** The 502 for a submission the node refused, with its answer and the refusals for the fee before it. */
function refusedError(error: unknown, node: NodeRefusal | undefined, feeAttempts: FeeAttempt[]): RelayError {
  const fields: Record<string, unknown> = {};
  if (node) fields.node = node;
  if (feeAttempts.length > 0) fields.feeAttempts = feeAttempts;
  return new RelayError(
    502,
    `the node refused the transaction: ${node ? refusalText(node) : errorText(error)}`,
    undefined,
    Object.keys(fields).length > 0 ? fields : undefined,
  );
}

export class RelayWallet {
  #latest: FacadeState | undefined;
  #subscription: Rx.Subscription | undefined;
  #saveTimer: NodeJS.Timeout | undefined;
  #progressTimer: NodeJS.Timeout | undefined;
  #kept = new Map<string, Kept>();
  /** The facade's cost parameters: the same object the dust wallet reads at each fee computation. */
  readonly #cost: { feeBlocksMargin: number; additionalFeeOverhead: bigint };
  /** Resolves when the last submitted transaction has settled for the next DUST spend; never rejects. */
  #settled: Promise<void> = Promise.resolve();
  readonly startedAt = new Date();
  readonly restoredFromDisk: boolean;
  readonly feePolicy: FeePolicy;
  syncedAt: Date | undefined;
  /** `feeRefusals`: submissions the node refused for their fee; `feeRetries`: transactions balanced again and
   *  submitted after one; `acceptedAfterFeeRetry`: transactions the node accepted after at least one. */
  stats = { balanced: 0, submitted: 0, refused: 0, failed: 0, feeRefusals: 0, feeRetries: 0, acceptedAfterFeeRetry: 0 };

  private readonly cfg: RelayConfig;
  private readonly facade: WalletFacade;
  private readonly signSegment: (payload: Uint8Array) => Promise<ledger.Signature>;
  private readonly coinPublicKey: string;

  private constructor(
    cfg: RelayConfig,
    facade: WalletFacade,
    signSegment: (payload: Uint8Array) => Promise<ledger.Signature>,
    coinPublicKey: string,
    restored: boolean,
    cost: { feeBlocksMargin: number; additionalFeeOverhead: bigint },
  ) {
    this.cfg = cfg;
    this.feePolicy = cfg.feePolicy;
    this.#cost = cost;
    this.facade = facade;
    this.signSegment = signSegment;
    this.coinPublicKey = coinPublicKey;
    this.restoredFromDisk = restored;
  }

  static async open(cfg: RelayConfig): Promise<RelayWallet> {
    const keys = deriveRoleSeeds(cfg.seed);
    const networkId = cfg.networkId;
    const coinPublicKey = ledger.ZswapSecretKeys.fromSeed(keys[Roles.Zswap]).coinPublicKey;
    const unshieldedKeystore = createKeystore({ kind: 'schnorr', secret: keys[Roles.NightExternal] }, networkId);

    mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
    const snapshot = readSnapshot(cfg.stateDir, networkId, coinPublicKey);

    const cost = { feeBlocksMargin: 0, additionalFeeOverhead: 0n };
    const configuration = {
      networkId,
      indexerClientConnection: { indexerHttpUrl: cfg.indexerHttpUrl, indexerWsUrl: cfg.indexerWsUrl },
      provingServerUrl: new URL(cfg.proofServerUrl),
      relayURL: new URL(cfg.nodeWsUrl),
      costParameters: cost,
      txHistoryStorage: new NoOpTransactionHistoryStorage(),
    };

    const restoredParts = { shielded: false, unshielded: false, dust: false };
    const facade = await WalletFacade.init({
      configuration,
      shielded: (c) => {
        if (snapshot) {
          const r = ShieldedWallet(c).tryRestore(snapshot.shielded);
          if (r._tag === 'Right') {
            restoredParts.shielded = true;
            return r.right;
          }
          log('warn', 'shielded snapshot unreadable; syncing from the start', { error: errorText(r.left) });
        }
        return ShieldedWallet(c).startWithSeed(keys[Roles.Zswap]);
      },
      unshielded: (c) => {
        if (snapshot) {
          const r = UnshieldedWallet(c).tryRestore(snapshot.unshielded);
          if (r._tag === 'Right') {
            restoredParts.unshielded = true;
            return r.right;
          }
          log('warn', 'unshielded snapshot unreadable; syncing from the start', { error: errorText(r.left) });
        }
        return UnshieldedWallet(c).startWithPublicKey(PublicKey.fromKeyStore(unshieldedKeystore));
      },
      dust: (c) => {
        if (snapshot) {
          const r = DustWallet(c).tryRestore(snapshot.dust);
          if (r._tag === 'Right') {
            restoredParts.dust = true;
            return r.right;
          }
          log('warn', 'dust snapshot unreadable; syncing from the start', { error: errorText(r.left) });
        }
        return DustWallet(c).startWithSeed(keys[Roles.Dust]);
      },
    });
    await facade.start({ shielded: keys[Roles.Zswap], unshielded: keys[Roles.NightExternal], dust: keys[Roles.Dust] });

    const signSegment = (payload: Uint8Array) => unshieldedKeystore.signDataAsync(payload);
    const wallet = new RelayWallet(cfg, facade, signSegment, coinPublicKey, restoredParts.shielded && restoredParts.unshielded && restoredParts.dust, cost);
    wallet.#subscription = facade.state().subscribe({
      next: (s) => {
        wallet.#latest = s;
        if (s.isSynced && !wallet.syncedAt) {
          wallet.syncedAt = new Date();
          log('info', 'wallet synced', {
            ms: wallet.syncedAt.getTime() - wallet.startedAt.getTime(),
            restoredFromDisk: wallet.restoredFromDisk,
          });
          void wallet.persist();
        }
      },
      error: (e) => log('error', 'wallet state stream failed', { error: errorText(e) }),
    });
    wallet.#saveTimer = setInterval(() => void wallet.persist(), cfg.saveIntervalMs);
    wallet.#saveTimer.unref();
    // While the first sync runs (on a public network it can take a long time), log where each wallet stands.
    wallet.#progressTimer = setInterval(() => {
      const p = wallet.progress();
      if (p && !wallet.isSynced) log('info', 'sync progress', p);
    }, 60_000);
    wallet.#progressTimer.unref();
    return wallet;
  }

  get isSynced(): boolean {
    return this.#latest?.isSynced === true;
  }

  progress() {
    const s = this.#latest;
    if (!s) return undefined;
    return {
      shielded: progressOf(s.shielded as unknown as WalletProgress),
      unshielded: progressOf(s.unshielded as unknown as WalletProgress),
      dust: progressOf(s.dust as unknown as WalletProgress),
    };
  }

  /** Writes the synced state to disk. The snapshots carry no key material (wallet SDK: "A snapshot carries no key
   *  material by design"); the relay test checks the file for the seed and the role seeds. */
  async persist(): Promise<void> {
    const s = this.#latest;
    if (!s || !s.isSynced) return;
    try {
      const snap: Snapshot = {
        format: STATE_FORMAT,
        version: 1,
        networkId: this.cfg.networkId,
        coinPublicKey: this.coinPublicKey,
        savedAt: new Date().toISOString(),
        shielded: s.shielded.serialize(),
        unshielded: s.unshielded.serialize(),
        dust: s.dust.serialize(),
      };
      const file = path.join(this.cfg.stateDir, STATE_FILE);
      writeFileSync(`${file}.tmp`, JSON.stringify(snap), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (e) {
      log('warn', 'could not save the wallet state', { error: errorText(e) });
    }
  }

  status() {
    const s = this.#latest;
    const now = new Date();
    if (!s) return { synced: false, networkId: this.cfg.networkId };
    const nightType = ledger.nativeToken().raw;
    const dustSpecks = s.dust.balance(now);
    return {
      synced: s.isSynced,
      networkId: this.cfg.networkId,
      startedAt: this.startedAt.toISOString(),
      syncedAt: this.syncedAt?.toISOString() ?? null,
      restoredFromDisk: this.restoredFromDisk,
      addresses: {
        shielded: MidnightBech32m.encode(this.cfg.networkId, s.shielded.address).asString(),
        unshielded: MidnightBech32m.encode(this.cfg.networkId, s.unshielded.address).asString(),
        dust: MidnightBech32m.encode(this.cfg.networkId, s.dust.address).asString(),
      },
      balances: {
        night: (s.unshielded.balances[nightType] ?? 0n).toString(),
        dust: dustText(dustSpecks),
        dustSpecks: dustSpecks.toString(),
        unshielded: Object.fromEntries(Object.entries(s.unshielded.balances).map(([k, v]) => [k, v.toString()])),
        shielded: Object.fromEntries(Object.entries(s.shielded.balances).map(([k, v]) => [k, v.toString()])),
      },
      coins: {
        dustAvailable: s.dust.availableCoins.length,
        dustPending: s.dust.pendingCoins.length,
        shieldedAvailable: s.shielded.availableCoins.length,
        unshieldedAvailable: s.unshielded.availableCoins.length,
      },
      // Transactions the wallet balanced, finalized or submitted and still awaits an answer for.
      pendingTransactions: s.lifecycle.filter(isAwaiting).length,
      progress: this.progress(),
    };
  }

  #requireSynced(): void {
    if (!this.isSynced) throw new RelayError(503, 'the relay wallet is not synced yet', 10);
  }

  /** The wallet's own DUST roots, from its ledger-v9 DUST state (the dust wallet's V2 variant); none before that
   *  variant runs. */
  #localDustRoots(): DustRoots | undefined {
    const dust = this.#latest?.dust;
    if (!dust) return undefined;
    const core = coreStateOf(dust);
    if (core._tag !== 'Some') return undefined;
    const local = core.value.state;
    return { commitment: local.commitmentTreeRoot(), generation: local.generatingTreeRoot() };
  }

  /** One indexer read: the block that holds `txId` (if indexed yet) and the latest block with its DUST roots. */
  async #indexerAfter(txId: string): Promise<{ txHeight: number | undefined; latestHeight: number; roots: DustRoots | undefined } | undefined> {
    try {
      const res = await fetch(this.cfg.indexerHttpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: `query($offset: TransactionOffset!) {
            transactions(offset: $offset) { block { height } }
            block { height dustCommitmentMerkleTreeRoot dustGenerationMerkleTreeRoot } }`,
          variables: { offset: { identifier: txId } },
        }),
      });
      const j = (await res.json()) as {
        data?: {
          transactions?: { block?: { height?: number } }[];
          block?: { height?: number; dustCommitmentMerkleTreeRoot?: string; dustGenerationMerkleTreeRoot?: string };
        };
      };
      const b = j.data?.block;
      if (typeof b?.height !== 'number') return undefined;
      const commitment = b.dustCommitmentMerkleTreeRoot ? scaleCompactHex(b.dustCommitmentMerkleTreeRoot) : undefined;
      const generation = b.dustGenerationMerkleTreeRoot ? scaleCompactHex(b.dustGenerationMerkleTreeRoot) : undefined;
      return {
        txHeight: j.data?.transactions?.[0]?.block?.height,
        latestHeight: b.height,
        roots: commitment === undefined || generation === undefined ? undefined : { commitment, generation },
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Resolves once the block that holds `txId` has settled for the next DUST spend: the indexer has a later block, and
   * the wallet's DUST roots equal those of the indexer's latest block (when the indexer reports them).
   *
   * Why: the wallet SDK proves a DUST spend against the wallet's current DUST trees but dates it (`ctime`) with the
   * indexer's latest block, and the node checks the proof against its own trees at that time. When the newest block
   * is one that changed the DUST trees, the wallet and the indexer can each have it or not, and a spend balanced then
   * is refused as an invalid DUST spend proof (custom error 170). The relay's own previous transaction makes the newest
   * block such a block, at exactly the moment the next request leaves the queue. Gives up after 20 s.
   */
  async #settleAfter(txId: string): Promise<void> {
    const started = Date.now();
    for (;;) {
      const r = await this.#indexerAfter(txId);
      const local = this.#localDustRoots();
      if (r?.txHeight !== undefined && r.latestHeight > r.txHeight) {
        const same = r.roots === undefined || (local !== undefined && local.commitment === r.roots.commitment && local.generation === r.roots.generation);
        if (same) {
          log('info', 'settled', { txId, txHeight: r.txHeight, latestHeight: r.latestHeight, ms: Date.now() - started });
          return;
        }
      }
      if (Date.now() - started >= 20_000) {
        log('warn', 'the previous transaction did not settle within 20 s; balancing anyway', { txId });
        return;
      }
      await delay(250);
    }
  }

  /** Waits until the relay's last submitted transaction has settled (see #settleAfter); returns how long it waited. */
  async settled(): Promise<number> {
    const started = Date.now();
    await this.#settled;
    return Date.now() - started;
  }

  /** Runs `fn` with the facade's `additionalFeeOverhead` set to `overhead`, and sets it back to 0. */
  async #withOverhead<T>(overhead: bigint, fn: () => Promise<T>): Promise<T> {
    this.#cost.additionalFeeOverhead = overhead;
    try {
      return await fn();
    } finally {
      this.#cost.additionalFeeOverhead = 0n;
    }
  }

  /** The estimate (the SDK's fee at the latest block's price, no margin), once the wallet's DUST covers the fee to
   *  declare at `multiplierMilli` (the dust view lags the chain by a sync cycle; Passport's waitForDustFeeBudget).
   *  Gives up at the configured wait or 10 s before the TTL, whichever is first. */
  async #waitForDust(handle: Parameters<WalletFacade['estimateTransactionFee']>[0], ttl: Date, multiplierMilli: number): Promise<bigint> {
    const deadline = Math.min(Date.now() + this.cfg.dustWaitMs, ttl.getTime() - 10_000);
    let waited = false;
    for (;;) {
      let overhead = 0n;
      try {
        const estimate = await this.#withOverhead(0n, () => this.facade.estimateTransactionFee(handle, { ttl }));
        // The same estimate with the overhead of the fee to declare fails while the DUST cannot cover that fee.
        overhead = declaredFee(this.feePolicy, estimate, multiplierMilli) - estimate;
        await this.#withOverhead(overhead, () => this.facade.estimateTransactionFee(handle, { ttl }));
        if (waited) log('info', 'enough DUST for the fee now');
        return estimate;
      } catch (e) {
        if (overhead < 0n && /fees out of range/i.test(errorText(e))) {
          // The SDK adds the overhead to the fee of the user's part alone too, and the ledger refuses a negative fee.
          throw new RelayError(422, `the fee to declare at multiplier ${multiplierMilli / 1000} is below what this transaction's own part pays: ${errorText(e)}`);
        }
        if (!/insufficient funds|could not balance dust/i.test(errorText(e))) {
          throw new RelayError(422, `the fee cannot be estimated: ${errorText(e)}`);
        }
      }
      if (!waited) log('info', 'waiting for the wallet to generate enough DUST');
      waited = true;
      if (Date.now() >= deadline) throw new RelayError(503, 'the relay wallet has not enough DUST for the fee', 30);
      await delay(Math.min(2_000, Math.max(0, deadline - Date.now())));
    }
  }

  /**
   * Balances DUST only at multiplier `multiplierMilli` (the policy's start by default), signs, proves the DUST spend
   * and binds. Nothing is spent unless this returns: every failure after balancing gives the reservation back. The
   * proved input is kept until the transaction is submitted or its TTL has passed.
   */
  async balance(bytes: Uint8Array, askedTtl: Date | undefined, multiplierMilli = this.feePolicy.startMilli): Promise<BalanceResult> {
    parseTransaction(bytes, 'Unbound');
    this.#requireSynced();
    const ttl = ttlFor(askedTtl, this.cfg.txTtlMs);
    // No facade.validateTransaction here: it checks against a ledger state built from the ledger parameters alone,
    // with no contracts in it, so it refuses every contract call ("call to non-existant contract"). The node is the
    // judge; a refused transaction pays no fee, and its DUST is released below.
    const handle = this.facade.adoptTransaction(bytes, 'Unbound');
    let estimate = await this.#waitForDust(handle, ttl, multiplierMilli);
    // The balance declares its own fee plus the overhead set from the estimate. That fee can differ from the estimate:
    // a block with another price can come in between, and the DUST spend the SDK builds for the fee to declare can
    // differ in size from the one it estimated with (the fee moved by about 0.00001 DUST either way on the localnet).
    // A balance that declares at least max(floor, m × its own fee) is kept; one that declares less is balanced again
    // (before any proof) from its own fee, at most twice.
    let recipe: Recipe;
    for (let attempt = 1; ; attempt++) {
      const overhead = declaredFee(this.feePolicy, estimate, multiplierMilli) - estimate;
      try {
        recipe = await this.#withOverhead(overhead, () => this.facade.balanceUnboundTransaction(handle, { ttl, tokenKindsToBalance: ['dust'] }));
      } catch (e) {
        throw new RelayError(422, `the transaction cannot be balanced: ${errorText(e)}`);
      }
      let declared: bigint;
      try {
        declared = declaredInRecipe(recipe);
      } catch (e) {
        await this.facade.revert(recipe, 'relay: balancing did not complete').catch((r) =>
          log('warn', 'revert after a failed balancing failed', { error: errorText(r) }));
        throw new RelayError(502, `the balanced transaction cannot be read: ${errorText(e)}`);
      }
      const priced = declared - overhead;
      if (declaresEnough(this.feePolicy, declared, priced, multiplierMilli)) {
        estimate = priced;
        break;
      }
      if (attempt === 3) {
        log('warn', "the transaction's fee kept changing while balancing; declaring the last balance", {
          estimatedFeeSpecks: priced,
          declaredFeeSpecks: declared,
          feeMultiplier: multiplierMilli / 1000,
        });
        estimate = priced;
        break;
      }
      log('info', "the transaction's fee changed while balancing; balancing again", { estimatedFeeSpecks: estimate, pricedFeeSpecks: priced });
      await this.facade.revert(recipe, 'relay: balanced again at the latest price').catch((r) =>
        log('warn', 'revert after a failed balancing failed', { error: errorText(r) }));
      estimate = priced;
    }
    let signed: Awaited<ReturnType<WalletFacade['signRecipe']>>;
    try {
      signed = await this.facade.signRecipe(recipe, this.signSegment);
    } catch (e) {
      await this.facade.revert(recipe, 'relay: balancing did not complete').catch((r) =>
        log('warn', 'revert after a failed balancing failed', { error: errorText(r) }));
      throw new RelayError(502, `the DUST spend could not be proved or bound: ${errorText(e)}`);
    }
    // A failed finalizeRecipe gives every part of the recipe back itself.
    let finalized: Awaited<ReturnType<WalletFacade['finalizeRecipe']>>;
    try {
      finalized = await this.facade.finalizeRecipe(signed);
    } catch (e) {
      throw new RelayError(502, `the DUST spend could not be proved or bound: ${errorText(e)}`);
    }
    try {
      const out = finalized.serialize();
      const tx = parseTransaction(out, 'Finalized');
      const result: BalanceResult = {
        finalized: out,
        txHash: tx.transactionHash(),
        identifiers: tx.identifiers(),
        ttl,
        estimatedFeeSpecks: estimate,
        declaredFeeSpecks: declaredFeeOf(tx),
        multiplierMilli,
      };
      this.stats.balanced++;
      this.#keep(bytes, askedTtl, result, finalized);
      return result;
    } catch (e) {
      await this.facade.revertTransaction(finalized, 'relay: balancing did not complete').catch((r) =>
        log('warn', 'revert after a failed balancing failed', { error: errorText(r) }));
      if (e instanceof RelayError) throw e;
      throw new RelayError(502, `the DUST spend could not be proved or bound: ${errorText(e)}`);
    }
  }

  /** Keeps a balanced transaction's input until it is submitted. One that is never submitted through the relay keeps
   *  its DUST reserved; once its TTL has passed it can no longer be included, so the reservation is given back. */
  #keep(unbound: Uint8Array, askedTtl: Date | undefined, result: BalanceResult, finalized: Parameters<WalletFacade['revertTransaction']>[0]): void {
    const { finalized: _bytes, ...balance } = result;
    const txHash = result.txHash;
    const ms = Math.max(0, result.ttl.getTime() - Date.now()) + 30_000;
    const timer = setTimeout(() => {
      this.#kept.delete(txHash);
      this.facade.revertTransaction(finalized, 'relay: balanced but not submitted before its TTL').then(
        () => log('info', 'released the DUST of a balanced transaction that was not submitted', { txHash }),
        (e) => log('warn', 'could not release an unsubmitted transaction', { txHash, error: errorText(e) }),
      );
    }, ms);
    timer.unref();
    this.#kept.set(txHash, { unbound, askedTtl, balance, timer });
  }

  /** Takes a kept transaction out (it is being submitted): its release timer stops. */
  #take(txHash: string): Kept | undefined {
    const kept = this.#kept.get(txHash);
    if (kept) {
      clearTimeout(kept.timer);
      this.#kept.delete(txHash);
    }
    return kept;
  }

  /**
   * Submits a finalized transaction. If the node refuses it for its fee and this relay balanced it, the same proved
   * input is balanced again at the next multiplier (doubled, up to the cap; at most three times) and submitted; the
   * user's proofs are not made again. Any other refusal is answered at once.
   */
  async submit(bytes: Uint8Array, rid?: string): Promise<SubmitResult> {
    const posted = parseTransaction(bytes, 'Finalized');
    this.#requireSynced();
    const kept = this.#take(posted.transactionHash());
    interface Candidate {
      tx: AnyLedgerTransaction;
      bytes: Uint8Array;
      txHash: string;
      balance: Kept['balance'] | undefined;
    }
    const declaredOf = (c: Candidate) => c.balance?.declaredFeeSpecks ?? declaredFeeOf(c.tx);
    const attemptOf = (r: { tx: Candidate; error: unknown }): FeeAttempt => ({
      txHash: r.tx.txHash,
      feeMultiplier: (r.tx.balance?.multiplierMilli ?? 0) / 1000,
      declaredFeeSpecks: declaredOf(r.tx).toString(),
      node: redactedRefusal(nodeRefusal(r.error)!),
    });
    try {
      const r = await submitWithFeeFallback<Candidate>({
        first: { tx: posted, bytes, txHash: posted.transactionHash(), balance: kept?.balance },
        retries: kept ? retriesAfter(this.feePolicy, kept.balance.multiplierMilli) : [],
        // The facade gives the DUST back itself when the failure proves that no block holds the transaction (the node
        // refused it, or it was never sent); otherwise the DUST stays booked until sync or the TTL settles it.
        submit: (c) => this.facade.submitTransaction(this.facade.adoptTransaction(c.bytes, 'Finalized')),
        isFeeRefusal: (e, c) => isFeeRefusal(nodeRefusal(e), c.tx),
        onFeeRefusal: (c, e, retriesLeft) => {
          this.stats.feeRefusals++;
          log('warn', 'refused for its fee', {
            rid,
            txHash: c.txHash,
            feeMultiplier: c.balance ? c.balance.multiplierMilli / 1000 : null,
            declaredFeeSpecks: declaredOf(c),
            node: refusalText(redactedRefusal(nodeRefusal(e)!)),
            retriesLeft,
          });
        },
        rebalance: async (multiplierMilli) => {
          this.stats.feeRetries++;
          await this.settled();
          const b = await this.balance(kept!.unbound, kept!.askedTtl, multiplierMilli);
          this.#take(b.txHash);
          const { finalized: _bytes, ...balance } = b;
          log('info', 'balanced again for the fee', {
            rid,
            txHash: b.txHash,
            feeMultiplier: multiplierMilli / 1000,
            estimatedFeeSpecks: b.estimatedFeeSpecks,
            declaredFeeSpecks: b.declaredFeeSpecks,
          });
          return { tx: parseTransaction(b.finalized, 'Finalized'), bytes: b.finalized, txHash: b.txHash, balance };
        },
      });
      this.stats.submitted++;
      if (r.refusedForFee.length > 0) this.stats.acceptedAfterFeeRetry++;
      this.#settled = this.#settleAfter(r.txId);
      return {
        txId: r.txId,
        txHash: r.accepted.txHash,
        balance: r.accepted.balance,
        declaredFeeSpecks: declaredOf(r.accepted),
        feeAttempts: r.refusedForFee.map(attemptOf),
      };
    } catch (e) {
      if (!(e instanceof SubmissionRefused)) throw e;
      const found = nodeRefusal(e.refusal);
      const attempts = (e.refusedForFee as { tx: Candidate; error: unknown }[]).map(attemptOf);
      if (attempts.length > 1) log('warn', 'refused for its fee at every multiplier', { rid, attempts: attempts.length });
      throw refusedError(e.refusal, found && redactedRefusal(found), attempts);
    }
  }

  async close(): Promise<void> {
    if (this.#saveTimer) clearInterval(this.#saveTimer);
    if (this.#progressTimer) clearInterval(this.#progressTimer);
    await this.persist();
    this.#subscription?.unsubscribe();
    await this.facade.stop();
  }
}

function readSnapshot(stateDir: string, networkId: string, coinPublicKey: string): Snapshot | undefined {
  let text: string;
  try {
    text = readFileSync(path.join(stateDir, STATE_FILE), 'utf8');
  } catch {
    return undefined;
  }
  try {
    const s = JSON.parse(text) as Snapshot;
    if (s.format !== STATE_FORMAT || s.version !== 1) throw new Error('unknown format');
    if (s.networkId !== networkId) {
      log('warn', 'the saved wallet state is for another network; syncing from the start', { saved: s.networkId });
      return undefined;
    }
    if (s.coinPublicKey !== coinPublicKey) {
      log('warn', 'the saved wallet state belongs to another wallet; syncing from the start');
      return undefined;
    }
    log('info', 'restoring the saved wallet state', { savedAt: s.savedAt });
    return s;
  } catch (e) {
    log('warn', 'the saved wallet state is unreadable; syncing from the start', { error: errorText(e) });
    return undefined;
  }
}

