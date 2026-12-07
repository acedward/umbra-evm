// The relay's wallet: one wallet-sdk facade (wallet-sdk 2.0.1's set: facade 5.0.1, ledger-v9 1.0.2), built as
// Passport's contract/src/node/wallet.ts builds its funding wallet, plus a snapshot of the synced state on disk.
//
// Balancing follows Passport's balanceTx path (wallet.ts:223-239): adoptTransaction(bytes, 'Unbound') →
// balanceUnboundTransaction → signRecipe → finalizeRecipe, with one difference: only DUST is balanced (spec decision 7:
// the relay "only balances and proves the dust addition part"; decision 8: it never supplies coins). The DUST spend is
// proved by the relay's own proof server (the facade's provingServerUrl).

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
import type { FeeMargin } from './fee-margin.ts';
import { errorText, log, redact } from './log.ts';
import { nodeRefusal, refusalText } from './node-refusal.ts';
import { scaleCompactHex } from './scale.ts';

const STATE_FILE = 'wallet-state.json';
const STATE_FORMAT = 'umbra-evm-relay-wallet-state';
const SPECK_PER_DUST = 10n ** 15n;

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

function dustText(specks: bigint): string {
  const whole = specks / SPECK_PER_DUST;
  const frac = (specks % SPECK_PER_DUST).toString().padStart(15, '0').replace(/0+$/, '');
  return frac === '' ? whole.toString() : `${whole}.${frac}`;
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
  estimatedFeeSpecks: bigint;
}

export class RelayWallet {
  #latest: FacadeState | undefined;
  #subscription: Rx.Subscription | undefined;
  #saveTimer: NodeJS.Timeout | undefined;
  #progressTimer: NodeJS.Timeout | undefined;
  #unsubmitted = new Map<string, NodeJS.Timeout>();
  /** Resolves when the last submitted transaction has settled for the next DUST spend; never rejects. */
  #settled: Promise<void> = Promise.resolve();
  readonly startedAt = new Date();
  readonly restoredFromDisk: boolean;
  /** The fee margin every DUST spend is balanced with. */
  readonly feeMargin: FeeMargin;
  syncedAt: Date | undefined;
  stats = { balanced: 0, submitted: 0, refused: 0, failed: 0 };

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
    feeMargin: FeeMargin,
  ) {
    this.cfg = cfg;
    this.feeMargin = feeMargin;
    this.facade = facade;
    this.signSegment = signSegment;
    this.coinPublicKey = coinPublicKey;
    this.restoredFromDisk = restored;
  }

  static async open(cfg: RelayConfig, feeMargin: FeeMargin): Promise<RelayWallet> {
    const keys = deriveRoleSeeds(cfg.seed);
    const networkId = cfg.networkId;
    const coinPublicKey = ledger.ZswapSecretKeys.fromSeed(keys[Roles.Zswap]).coinPublicKey;
    const unshieldedKeystore = createKeystore({ kind: 'schnorr', secret: keys[Roles.NightExternal] }, networkId);

    mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
    const snapshot = readSnapshot(cfg.stateDir, networkId, coinPublicKey);

    const configuration = {
      networkId,
      indexerClientConnection: { indexerHttpUrl: cfg.indexerHttpUrl, indexerWsUrl: cfg.indexerWsUrl },
      provingServerUrl: new URL(cfg.proofServerUrl),
      relayURL: new URL(cfg.nodeWsUrl),
      costParameters: { feeBlocksMargin: feeMargin.blocks },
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
    const wallet = new RelayWallet(cfg, facade, signSegment, coinPublicKey, restoredParts.shielded && restoredParts.unshielded && restoredParts.dust, feeMargin);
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

  /** Waits until the wallet's DUST covers the fee (the dust view lags the chain by a sync cycle; Passport's
   *  waitForDustFeeBudget). Gives up at the configured wait or 10 s before the TTL, whichever is first. */
  async #waitForDust(handle: Parameters<WalletFacade['estimateTransactionFee']>[0], ttl: Date): Promise<bigint> {
    const deadline = Math.min(Date.now() + this.cfg.dustWaitMs, ttl.getTime() - 10_000);
    let waited = false;
    for (;;) {
      try {
        const fee = await this.facade.estimateTransactionFee(handle, { ttl });
        if (waited) log('info', 'enough DUST for the fee now');
        return fee;
      } catch (e) {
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

  /** Balances DUST only, signs, proves the DUST spend and binds. Nothing is spent unless this returns: every failure
   *  after balancing gives the reservation back. */
  async balance(bytes: Uint8Array, ttl: Date): Promise<BalanceResult> {
    parseTransaction(bytes, 'Unbound');
    this.#requireSynced();
    // No facade.validateTransaction here: it checks against a ledger state built from the ledger parameters alone,
    // with no contracts in it, so it refuses every contract call ("call to non-existant contract"). The node is the
    // judge; a refused transaction pays no fee, and its DUST is released below.
    const handle = this.facade.adoptTransaction(bytes, 'Unbound');
    const estimatedFeeSpecks = await this.#waitForDust(handle, ttl);
    let recipe: Awaited<ReturnType<WalletFacade['balanceUnboundTransaction']>>;
    try {
      recipe = await this.facade.balanceUnboundTransaction(handle, { ttl, tokenKindsToBalance: ['dust'] });
    } catch (e) {
      throw new RelayError(422, `the transaction cannot be balanced: ${errorText(e)}`);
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
      const txHash = tx.transactionHash();
      const identifiers = tx.identifiers();
      this.stats.balanced++;
      this.#scheduleRevert(txHash, finalized, ttl);
      return { finalized: out, txHash, identifiers, estimatedFeeSpecks };
    } catch (e) {
      await this.facade.revertTransaction(finalized, 'relay: balancing did not complete').catch((r) =>
        log('warn', 'revert after a failed balancing failed', { error: errorText(r) }));
      if (e instanceof RelayError) throw e;
      throw new RelayError(502, `the DUST spend could not be proved or bound: ${errorText(e)}`);
    }
  }

  /** A balanced transaction that is never submitted through the relay keeps its DUST reserved; once its TTL has passed
   *  it can no longer be included, so the reservation is given back. */
  #scheduleRevert(txHash: string, finalized: Parameters<WalletFacade['revertTransaction']>[0], ttl: Date): void {
    const ms = Math.max(0, ttl.getTime() - Date.now()) + 30_000;
    const timer = setTimeout(() => {
      this.#unsubmitted.delete(txHash);
      this.facade.revertTransaction(finalized, 'relay: balanced but not submitted before its TTL').then(
        () => log('info', 'released the DUST of a balanced transaction that was not submitted', { txHash }),
        (e) => log('warn', 'could not release an unsubmitted transaction', { txHash, error: errorText(e) }),
      );
    }, ms);
    timer.unref();
    this.#unsubmitted.set(txHash, timer);
  }

  async submit(bytes: Uint8Array): Promise<string> {
    const tx = parseTransaction(bytes, 'Finalized');
    this.#requireSynced();
    const txHash = tx.transactionHash();
    const handle = this.facade.adoptTransaction(bytes, 'Finalized');
    const timer = this.#unsubmitted.get(txHash);
    try {
      const id = await this.facade.submitTransaction(handle);
      if (timer) {
        clearTimeout(timer);
        this.#unsubmitted.delete(txHash);
      }
      this.stats.submitted++;
      this.#settled = this.#settleAfter(id);
      return id;
    } catch (e) {
      // The facade gives the DUST back itself when the failure proves that no block holds the transaction (the node
      // refused it, or it was never sent); otherwise the DUST stays booked until sync or the TTL settles it.
      if (timer) {
        clearTimeout(timer);
        this.#unsubmitted.delete(txHash);
      }
      const refusal = nodeRefusal(e);
      if (!refusal) throw new RelayError(502, `the node refused the transaction: ${errorText(e)}`);
      const node = {
        ...refusal,
        message: redact(refusal.message),
        ...(refusal.data === undefined ? {} : { data: redact(refusal.data) }),
      };
      throw new RelayError(502, `the node refused the transaction: ${refusalText(node)}`, undefined, { node });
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

