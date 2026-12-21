// The Passport account of one MetaMask address: create, restore, read what it holds, and withdraw.
//
// Every transaction is built here with Passport's client, proved by the user's proof server and balanced and
// submitted by the relay (providers.ts). MetaMask signs only: the two privacy-key requests (`personal_sign`), and one
// readable request (`eth_signTypedData_v4`) per withdrawal and per change record.

import { createCallTxOptions, submitCallTx } from '@midnight-ntwrk/midnight-js-contracts';
import { MidnightBech32m, ShieldedAddress } from '@midnightntwrk/wallet-sdk-address-format';

import { CustodyAccount } from '../vendor/passport/src/wallet/account.js';
import type { Ledger } from '../vendor/passport/src/wallet/contract.js';
import { inboxWalk } from '../vendor/passport/src/wallet/discovery.js';
import type { SiteAmount } from '../vendor/passport/src/wallet/evm-k256-codec.js';
import { bytesToHex, hexToBytes } from '../vendor/passport/src/wallet/hex.js';
import { sealInboxEntry, type EncKeyPair } from '../vendor/passport/src/wallet/inbox.js';
import { authArgs, type Authorisation } from '../vendor/passport/src/wallet/signer.js';
import {
  EvmK256Device,
  appendInboxWithEvmK256,
  enrolEvmBlind,
  evmK256DeviceFinds,
  withdrawShieldedWithEvmK256,
  type EvmK256Authorisation,
  type EvmK256CustodySurface,
  type EvmK256RosterRecord,
} from '../vendor/passport/src/wallet/signer-evm-k256.js';
import { emptyCoinStore } from '../vendor/passport/src/wallet/witnesses.js';

import {
  contractActions,
  contractCoinCommitment,
  contractCoinNullifier,
  latestContractAction,
  merkleIndexIn,
  nullifiersOf,
  transactionByHash,
  type ChainTransaction,
} from './chain.ts';
import { InjectedWallet, WalletRejected, requestAccount, type Eip1193 } from './eip1193.ts';
import { logMark } from './log.ts';
import { encKeyPairFromSignature } from './privacy-keys.ts';
import { compiledAccount, nowProving, onTx, pageProviders, proofServerAnswers, relayStatus, type PageProviders } from './providers.ts';
import { otherRelayNetwork, proofServerCommand, type Settings } from './settings.ts';
import { shortAddress } from './short.ts';
import { DATABASE_PREFIX, PageStore, databaseName, indexedDbPrivateStateProvider } from './storage.ts';
import { tokenSymbol } from './token-names.ts';

/** Transactions of an account's creation: the deployment, 13 maintenance updates, the activation. */
export const CREATION_TXS = 15;
/** Every account of a wallet uses account index 0 (a stopped deployment never got a device entry). */
const ACCOUNT_INDEX = 0;

/** The steps an operation shows (ui.ts draws them). */
export interface Op {
  state(i: number, cls: 'signing' | 'proving' | 'fees' | 'sent' | 'reading', text: string): void;
  note(i: number, text: string): void;
  part(i: number, k: number, n: number): void;
  done(i: number, text?: string): void;
  skip(i: number, text: string): void;
  headline(text: string): void;
}

/** A refusal the page explains in its own words; nothing was sent unless it says so. */
export class PageError extends Error {
  override readonly name = 'PageError';
  constructor(message: string, readonly dockerLine?: string) {
    super(message);
  }
}

interface AccountRecord {
  address: string;
  network: string;
  /** The block of the account's deployment: where an action replay starts. */
  deployHeight?: number;
  /** Whether the account's inbox key (`enc_key`) is this wallet's: otherwise deposits cannot be read here. */
  inboxReadable: boolean;
}

interface EncRecord {
  publicKeyHex: string;
  secretKeyHex: string;
}

export interface DeploymentRecord {
  state: 'running' | 'stopped' | 'done';
  startedAt: string;
  address?: string;
  /** Transaction ids the relay submitted, in order (1 = the deployment, 15 = the activation). */
  submitted: string[];
  error?: string;
}

export interface KnownCoin {
  nonceHex: string;
  colorHex: string;
  value: string;
  /** The coin's Merkle index, once its creating transaction is found. */
  mtIndex?: string;
  /** The transaction that created it. */
  txHash?: string;
  spent: boolean;
}

export interface Holding {
  colorHex: string;
  /** Sum of the unspent coins. */
  balance: bigint;
  coins: KnownCoin[];
}

/** A change coin whose inbox entry is not on chain yet (its MetaMask approval was refused or failed). */
interface PendingChange {
  nonceHex: string;
  colorHex: string;
  value: string;
  withdrawTx: string;
}

/** Coins grouped by token type, with the sum of the unspent ones. */
export function holdingsOf(coins: KnownCoin[]): Holding[] {
  const byColor = new Map<string, Holding>();
  for (const c of coins) {
    const h = byColor.get(c.colorHex) ?? { colorHex: c.colorHex, balance: 0n, coins: [] };
    h.coins.push(c);
    if (!c.spent) h.balance += BigInt(c.value);
    byColor.set(c.colorHex, h);
  }
  return [...byColor.values()];
}

const siteOf = (colorHex: string): SiteAmount => ({ decimals: 0, symbol: tokenSymbol(colorHex) });

export function explain(e: unknown): Error {
  if (e instanceof PageError) return e;
  if (e instanceof WalletRejected) return new PageError('You rejected the request in your wallet. Nothing was proved or submitted.');
  const message = e instanceof Error ? e.message : String(e);
  if (/not deterministic/.test(message)) {
    return new PageError('Your wallet signed the privacy-key request twice with different signatures, so it cannot control a Passport account. Nothing was deployed.');
  }
  if (/refused before proving/.test(message)) return new PageError(`The signature came from another address than your connected one: ${message.replace(/^signer: /, '')}. Nothing was proved or submitted.`);
  return e instanceof Error ? e : new Error(message);
}

/** Stops before any signature when the relay or (for a proving operation) the proof server is not reachable. */
export async function preflight(settings: Settings, needsProofs: boolean, opts: { sameNetwork?: boolean } = {}): Promise<void> {
  if (!settings.relayUrl) throw new PageError('Set the relay in Settings first.');
  // The relay's wallet can be unsynced for a moment, for example just after it submits: wait up to a minute.
  let status = await relayStatus(settings);
  for (let waited = 0; status.synced !== true; waited += 2000) {
    if (waited >= 60_000) throw new PageError('The relay\'s wallet is not synced yet. Try again in a minute.');
    await new Promise((ok) => setTimeout(ok, 2000));
    status = await relayStatus(settings);
  }
  const relayNetwork = opts.sameNetwork ? otherRelayNetwork(settings.networkId, status.networkId) : undefined;
  if (relayNetwork !== undefined) {
    throw new PageError(`The page's network is "${settings.networkId}", but the relay is on "${relayNetwork}". Set Midnight network to "${relayNetwork}" in Settings, Save, and try again. Nothing was signed.`);
  }
  if (needsProofs && !(await proofServerAnswers(settings.proofServer))) {
    const line = proofServerCommand(settings.proofServer);
    throw new PageError(`Your proof server does not answer at ${settings.proofServer}. Start it with Docker, then try again:`, line);
  }
}

/** A Midnight shielded address (`mn_shield-addr_<network>1…`) of `networkId`: its coin and encryption public keys, hex. */
export function parseShieldedAddress(text: string, networkId: string): { cpkHex: string; epkHex: string } {
  let parsed;
  try {
    parsed = MidnightBech32m.parse(text.trim());
  } catch {
    throw new PageError('That is not a Midnight address (mn_shield-addr_…).');
  }
  const network = typeof parsed.network === 'string' ? parsed.network : 'mainnet';
  if (network !== networkId) throw new PageError(`That address is for the network "${network}", not "${networkId}".`);
  let address: ShieldedAddress;
  try {
    address = ShieldedAddress.codec.decode(networkId as never, parsed);
  } catch {
    throw new PageError('That is not a shielded address (mn_shield-addr_…).');
  }
  return { cpkHex: address.coinPublicKeyString(), epkHex: address.encryptionPublicKeyString() };
}

/** A connected MetaMask address with its stored records and, once there is one, its Passport account. */
/**
 * Whether this browser holds an account of `evm` on `networkId`: the records a connect restores it from (the account,
 * the device and the key pair). Asks the wallet nothing, and creates no database for an address that has none.
 */
export async function holdsAccount(evm: string, networkId: string): Promise<boolean> {
  const name = databaseName(evm);
  if (typeof indexedDB.databases === 'function' && !(await indexedDB.databases()).some((d) => d.name === name)) return false;
  const store = await PageStore.open(evm);
  try {
    const rec = await store.record<AccountRecord>('account');
    if (!rec || rec.network !== networkId) return false;
    return (await store.record('device')) !== undefined && (await store.record('enc')) !== undefined;
  } finally {
    store.close();
  }
}

/**
 * Whether this browser holds an account on `networkId` for any MetaMask address: each `umbra-evm:<address>` database,
 * checked with `holdsAccount`. False where the browser cannot list its databases (no `indexedDB.databases`).
 */
export async function holdsAnyAccount(networkId: string): Promise<boolean> {
  if (typeof indexedDB.databases !== 'function') return false;
  for (const { name } of await indexedDB.databases()) {
    if (name?.startsWith(DATABASE_PREFIX) && (await holdsAccount(name.slice(DATABASE_PREFIX.length), networkId))) return true;
  }
  return false;
}

export class Session {
  account?: CustodyAccount;
  device?: EvmK256Device;
  enc?: EncKeyPair;
  record?: AccountRecord;
  holdings: Holding[] = [];
  /** The address the last wave deployment revealed (for a stopped attempt's record). */
  private deployingAt?: string;

  private constructor(
    readonly provider: Eip1193,
    readonly evm: string,
    readonly wallet: InjectedWallet,
    readonly store: PageStore,
    readonly settings: Settings,
    readonly pp: PageProviders,
  ) {}

  /** Connects the wallet (`eth_requestAccounts`) and opens its records; an account found there is connected. */
  static async open(provider: Eip1193, settings: Settings): Promise<Session> {
    const evm = await requestAccount(provider);
    const store = await PageStore.open(evm);
    let session: Session | undefined;
    const psp = indexedDbPrivateStateProvider(store, (address) => session?.noteDeployAddress(address));
    session = new Session(provider, evm, new InjectedWallet(provider, evm), store, settings, pageProviders(settings, psp));
    await session.restoreFromRecords();
    return session;
  }

  private noteDeployAddress(address: string): void {
    this.deployingAt = address;
    void this.updateDeployment({ address });
  }

  close(): void {
    this.store.close();
  }

  get networkId(): string {
    return this.settings.networkId;
  }

  async deployment(): Promise<DeploymentRecord | undefined> {
    return this.store.record<DeploymentRecord>('deployment');
  }

  private async updateDeployment(change: Partial<DeploymentRecord>): Promise<void> {
    const d = await this.deployment();
    if (d) await this.store.setRecord('deployment', { ...d, ...change });
  }

  /** The account and device from this browser's records: no signature, no transaction. */
  async restoreFromRecords(): Promise<boolean> {
    const rec = await this.store.record<AccountRecord>('account');
    const dev = await this.store.record<EvmK256RosterRecord>('device');
    const enc = await this.store.record<EncRecord>('enc');
    if (!rec || !dev || !enc || rec.network !== this.networkId) return false;
    this.device = EvmK256Device.fromRecord(dev, this.wallet);
    this.enc = { publicKey: hexToBytes(enc.publicKeyHex), secretKey: hexToBytes(enc.secretKeyHex) };
    this.record = rec;
    this.account = await this.connectAccount(rec.address);
    // As last read; Refresh reads the chain again.
    this.holdings = holdingsOf((await this.store.record<KnownCoin[]>('coins')) ?? []);
    return true;
  }

  private async connectAccount(address: string): Promise<CustodyAccount> {
    const psp = this.pp.providers.privateStateProvider;
    // A connect starts a fresh private state; older ones of this address are of no use.
    await psp.forContract(address).clear();
    return CustodyAccount.connect(this.pp.providers, compiledAccount(), address, emptyCoinStore(this.enc?.secretKey));
  }

  private preflight(needsProofs: boolean, opts: { sameNetwork?: boolean } = {}): Promise<void> {
    return preflight(this.settings, needsProofs, opts);
  }

  /** The two privacy-key signatures: the device (blind checked deterministic) and the account's X25519 key pair. */
  private async enrol(): Promise<{ device: EvmK256Device; enc: EncKeyPair }> {
    const e = await enrolEvmBlind(this.wallet, this.networkId, ACCOUNT_INDEX);
    return {
      device: new EvmK256Device(e.pk, e.blind, this.networkId, BigInt(ACCOUNT_INDEX), this.wallet),
      enc: encKeyPairFromSignature(e.canonical),
    };
  }

  private async saveKeys(device: EvmK256Device, enc: EncKeyPair): Promise<void> {
    await this.store.setRecord('device', device.toRecord());
    await this.store.setRecord('enc', { publicKeyHex: bytesToHex(enc.publicKey), secretKeyHex: bytesToHex(enc.secretKey) } satisfies EncRecord);
    this.device = device;
    this.enc = enc;
  }

  /**
   * Story 1: two privacy-key signatures, then the 14 deployment transactions and the activation. Step indexes: 1
   * signatures, 2 deployment, 3 maintenance updates, 4 activation.
   */
  async create(op: Op): Promise<{ address: string; earlier?: DeploymentRecord }> {
    try {
      // A new account's device is enrolled under the page's network id: refuse one that is not the relay's.
      await this.preflight(true, { sameNetwork: true });
      const earlier = await this.deployment();
      let previous: DeploymentRecord | undefined;
      if (earlier && earlier.state !== 'done') {
        previous = { ...earlier, state: 'stopped' };
        const attempts = (await this.store.record<DeploymentRecord[]>('earlier-attempts')) ?? [];
        await this.store.setRecord('earlier-attempts', [...attempts, previous]);
      }

      op.state(1, 'signing', 'signing');
      const { device, enc } = await this.enrol();
      op.note(1, 'identical signatures; privacy keys derived in this page');
      op.done(1, 'signed');
      await this.saveKeys(device, enc);

      const deployment: DeploymentRecord = { state: 'running', startedAt: new Date().toISOString(), submitted: [] };
      await this.store.setRecord('deployment', deployment);
      this.deployingAt = undefined;
      let n = 0;
      onTx({
        submitted: (txId) => {
          n += 1;
          deployment.submitted.push(txId);
          void this.updateDeployment({ submitted: [...deployment.submitted] });
          op.headline(`transaction ${n} of ${CREATION_TXS}`);
          if (n === 1) {
            op.note(2, `transaction 1 of ${CREATION_TXS} · tx ${shortAddress(txId)}`);
            op.state(2, 'sent', 'submitted');
          } else if (n <= CREATION_TXS - 1) {
            if (n === 2) op.done(2, 'accepted');
            op.part(3, n - 1, CREATION_TXS - 2);
            op.note(3, `transaction ${n} of ${CREATION_TXS} (${n - 1} of ${CREATION_TXS - 2} updates) · tx ${shortAddress(txId)}`);
          } else {
            op.note(4, `transaction ${n} of ${CREATION_TXS} · tx ${shortAddress(txId)}`);
            op.state(4, 'sent', 'submitted');
          }
        },
        balanced: () => {
          if (n === 0) op.state(2, 'fees', 'adding fee');
        },
      });

      nowProving('deployment (no circuit proof)');
      op.state(2, 'fees', 'building');
      const dormant = await CustodyAccount.deployDormant(this.pp.providers, compiledAccount(), device as never, enc);
      op.done(3, 'accepted');
      // The last update retired the maintenance authority: its key can sign nothing more.
      await this.pp.providers.privateStateProvider.removeSigningKey(dormant.address);
      const account = dormant.finish();

      op.state(4, 'proving', 'proving');
      nowProving('activate_initial_device_with_evm_k256');
      await account.callTx.activate_initial_device_with_evm_k256(...device.activationArgs(dormant.salt));
      op.done(4, 'accepted');
      onTx({});

      const actions = await contractActions(dormant.address).catch(() => []);
      const record: AccountRecord = {
        address: dormant.address,
        network: this.networkId,
        deployHeight: actions.find((a) => a.kind === 'ContractDeploy')?.height,
        inboxReadable: true,
      };
      await this.store.setRecord('account', record);
      await this.updateDeployment({ state: 'done', address: dormant.address });
      this.record = record;
      this.account = account;
      return { address: dormant.address, earlier: previous };
    } catch (e) {
      onTx({});
      const d = await this.deployment();
      if (d?.state === 'running') await this.updateDeployment({ state: 'stopped', address: d.address ?? this.deployingAt, error: e instanceof Error ? e.message : String(e) });
      throw explain(e);
    }
  }

  /** An account created elsewhere: two privacy-key signatures, kept only if the account holds this wallet's entry. */
  async restore(address: string, op: Op): Promise<void> {
    const clean = address.trim().replace(/^0x/, '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(clean)) throw new PageError('An account address is 64 hex characters.');
    try {
      op.state(1, 'reading', 'reading');
      // midnight-js waits for a deployment that has not happened yet: an address the indexer does not know is refused here.
      if (!(await latestContractAction(clean))) throw new PageError(`There is no contract at that address on ${this.networkId}. Nothing was signed.`);
      const account = await this.connectAccount(clean);
      op.done(1, 'found');
      op.state(2, 'signing', 'signing');
      const { device, enc } = await this.enrol();
      if (!(await evmK256DeviceFinds(account)(device))) {
        // The entry is derived with the page's network id: a different relay network is the likely cause. An account
        // enrolled under another id than its network's still restores under that id, so this is a hint, not a check.
        const relayNetwork = this.settings.relayUrl
          ? otherRelayNetwork(this.networkId, await relayStatus(this.settings).then((s) => s.networkId, () => undefined))
          : undefined;
        throw new PageError(
          relayNetwork === undefined
            ? 'That account holds no device entry of this wallet. Nothing was stored.'
            : `That account holds no device entry of this wallet under the network "${this.networkId}", and the relay is on "${relayNetwork}". Set Midnight network to "${relayNetwork}" in Settings, Save, and restore again. Nothing was stored.`,
        );
      }
      const l = await account.ledgerState();
      const inboxReadable = bytesToHex(l.enc_key) === bytesToHex(enc.publicKey);
      op.note(2, inboxReadable ? 'this wallet controls the account' : 'this wallet controls the account; its inbox key was not made from this wallet');
      op.done(2, 'restored');
      await this.saveKeys(device, enc);
      const actions = await contractActions(clean).catch(() => []);
      const record: AccountRecord = { address: clean, network: this.networkId, deployHeight: actions.find((a) => a.kind === 'ContractDeploy')?.height, inboxReadable };
      await this.store.setRecord('account', record);
      await this.store.setRecord('deployment', { state: 'done', startedAt: new Date().toISOString(), address: clean, submitted: [] } satisfies DeploymentRecord);
      // A fresh connection, now with the account's X25519 secret in its coin store.
      this.account = await this.connectAccount(clean);
      this.record = record;
    } catch (e) {
      throw explain(e);
    }
  }

  // ── What the account holds ────────────────────────────────────────────────

  private async cachedTransaction(hash: string): Promise<ChainTransaction> {
    const key = `tx:${hash}`;
    const known = await this.store.record<ChainTransaction>(key);
    if (known) return known;
    const t = await transactionByHash(hash);
    await this.store.setRecord(key, t);
    return t;
  }

  /**
   * The inbox walk with the account's X25519 secret, each coin's Merkle index from the transaction that created it,
   * and whether it is spent (its nullifier among the inputs of the account's withdrawals).
   */
  async readHoldings(): Promise<Holding[]> {
    if (!this.account || !this.record || !this.enc) return [];
    if (!this.record.inboxReadable) {
      this.holdings = [];
      return [];
    }
    const address = this.record.address;
    const l: Ledger = await this.account.ledgerState();
    const found = inboxWalk(l, this.enc.secretKey);
    const known = new Map(((await this.store.record<KnownCoin[]>('coins')) ?? []).map((c) => [c.nonceHex, c]));

    const needIndex = found.some((c) => known.get(bytesToHex(c.nonce))?.mtIndex === undefined);
    const actions = await contractActions(address, this.record.deployHeight ?? 0);
    const creating = actions.filter((a) => a.kind === 'ContractCall' && /^(deposit_shielded|withdraw_shielded)/.test(a.entryPoint ?? ''));
    const spending = actions.filter((a) => a.kind === 'ContractCall' && /^withdraw_shielded/.test(a.entryPoint ?? ''));
    const spent = new Set<string>();
    for (const a of spending) for (const nf of nullifiersOf((await this.cachedTransaction(a.txHash)).raw)) spent.add(nf);

    const coins: KnownCoin[] = [];
    for (const c of found) {
      const nonceHex = bytesToHex(c.nonce);
      const prior = known.get(nonceHex);
      const coin: KnownCoin = prior ?? { nonceHex, colorHex: bytesToHex(c.color), value: c.value.toString(), spent: false };
      if (coin.mtIndex === undefined && needIndex) {
        const commitment = contractCoinCommitment(c, address);
        for (const a of creating) {
          const index = merkleIndexIn(await this.cachedTransaction(a.txHash), commitment);
          if (index !== undefined) {
            coin.mtIndex = index.toString();
            coin.txHash = a.txHash;
            break;
          }
        }
      }
      coin.spent = spent.has(contractCoinNullifier(c, address));
      coins.push(coin);
    }
    await this.store.setRecord('coins', coins);
    this.holdings = holdingsOf(coins);
    return this.holdings;
  }

  async pendingChange(): Promise<PendingChange | undefined> {
    return this.store.record<PendingChange>('pending-change');
  }

  // ── Withdraw (story 2) ────────────────────────────────────────────────────

  /** The custody surface Passport's evm_k256 helpers call, with the recipient's encryption key for its output. */
  private surface(recipientCpkHex: string, recipientEpkHex: string): EvmK256CustodySurface {
    const account = this.account!;
    return {
      addressBytes: account.addressBytes,
      ledgerState: () => account.ledgerState(),
      heldCoin: (color) => account.heldCoin(color),
      rotateEncKeyWithAuth: (k, a) => account.rotateEncKeyWithAuth(k, a as Authorisation),
      appendInboxWithAuth: (entry, a) => account.appendInboxWithAuth(entry, a as Authorisation),
      withdrawUnshieldedWithAuth: () => Promise.reject(new Error('not used by the page')),
      withdrawShieldedToContractWithAuth: () => Promise.reject(new Error('not used by the page')),
      withdrawShieldedWithAuth: async (recipient: Uint8Array, color: Uint8Array, amount: bigint, a: EvmK256Authorisation) => {
        // The circuit pays `recipient`, a key other than the page's: midnight-js needs that key's encryption key.
        const options = createCallTxOptions(
          compiledAccount() as never,
          'withdraw_shielded_with_evm_k256' as never,
          account.address as never,
          account.privateStateId as never,
          new Map([[recipientCpkHex, recipientEpkHex]]) as never,
          [{ bytes: recipient }, color, amount, ...authArgs(a)] as never,
        );
        const r = (await submitCallTx(this.pp.providers, options as never)) as {
          public?: { txId?: string };
          private?: { result?: unknown };
        };
        const txId = r.public?.txId;
        if (!txId) throw new Error('the withdrawal returned no transaction id');
        const result = r.private?.result as { is_some?: boolean; value?: unknown } | undefined;
        return { txId, change: result?.is_some ? result.value : null };
      },
    };
  }

  /**
   * Withdraws `amount` of token `colorHex` to a shielded address. One coin pays: the smallest unspent one that
   * covers the amount. Steps: 0 approval, 1 withdrawal, 2 change approval, 3 change record.
   */
  async withdraw(colorHex: string, amount: bigint, to: string, op: Op): Promise<{ txId: string; changeTx?: string }> {
    const account = this.account;
    const device = this.device;
    if (!account || !device || !this.enc) throw new PageError('Create or restore an account first.');
    if (amount <= 0n) throw new PageError('Enter an amount above zero.');
    const recipient = parseShieldedAddress(to, this.networkId);
    const holding = this.holdings.find((h) => h.colorHex === colorHex);
    const usable = (holding?.coins ?? []).filter((c) => !c.spent && c.mtIndex !== undefined && BigInt(c.value) >= amount);
    usable.sort((a, b) => (BigInt(a.value) < BigInt(b.value) ? -1 : 1));
    const coin = usable[0];
    if (!coin) {
      const largest = (holding?.coins ?? []).filter((c) => !c.spent).reduce((m, c) => (BigInt(c.value) > m ? BigInt(c.value) : m), 0n);
      throw new PageError(`No single coin of ${tokenSymbol(colorHex)} holds ${amount}; the largest holds ${largest}. A withdrawal spends one coin.`);
    }
    try {
      await this.preflight(true);
      logMark(`Withdraw ${amount} ${tokenSymbol(colorHex)}`);
      const color = hexToBytes(colorHex);
      await account.putCoin({ nonce: hexToBytes(coin.nonceHex), color, value: BigInt(coin.value), mtIndex: BigInt(coin.mtIndex!) });

      op.state(0, 'signing', 'signing');
      onTx({
        proving: () => {
          op.done(0, 'signed');
          op.state(1, 'proving', 'proving');
        },
        downloading: () => {
          op.done(0, 'signed');
          op.state(1, 'proving', 'downloading the proving key');
        },
        balanced: () => op.state(1, 'fees', 'adding fee'),
        submitted: (txId) => {
          op.state(1, 'sent', 'submitted');
          op.note(1, `to ${shortAddress(to.trim())} · tx ${shortAddress(txId)}`);
        },
      });
      nowProving('withdraw_shielded_with_evm_k256');
      const out = await withdrawShieldedWithEvmK256(
        this.surface(recipient.cpkHex, recipient.epkHex), device, hexToBytes(recipient.cpkHex), color, amount, siteOf(colorHex),
      );
      op.done(1, 'accepted');
      coin.spent = true;
      await this.store.setRecord('coins', this.holdings.flatMap((h) => h.coins));

      const change = out.change as { nonce: Uint8Array; color: Uint8Array; value: bigint } | null;
      if (!change || change.value === 0n) {
        op.skip(2, 'no change');
        op.skip(3, 'no change');
        return { txId: out.txId };
      }
      const pending: PendingChange = { nonceHex: bytesToHex(change.nonce), colorHex: bytesToHex(change.color), value: change.value.toString(), withdrawTx: out.txId };
      await this.store.setRecord('pending-change', pending);
      const changeTx = await this.recordChange(op, 2);
      return { txId: out.txId, changeTx };
    } catch (e) {
      throw explain(e);
    } finally {
      onTx({});
    }
  }

  /** append_inbox for the pending change coin: its MetaMask approval, then the call. Steps `first` and `first + 1`. */
  async recordChange(op: Op, first = 0): Promise<string> {
    const pending = await this.pendingChange();
    if (!pending || !this.account || !this.device || !this.enc) throw new PageError('There is no change coin to record.');
    try {
      await this.preflight(true);
      const entry = sealInboxEntry(this.enc.publicKey, { nonce: hexToBytes(pending.nonceHex), color: hexToBytes(pending.colorHex), value: BigInt(pending.value) });
      op.state(first, 'signing', 'signing');
      onTx({
        proving: () => {
          op.done(first, 'signed');
          op.state(first + 1, 'proving', 'proving');
        },
        downloading: () => {
          op.done(first, 'signed');
          op.state(first + 1, 'proving', 'downloading the proving key');
        },
        balanced: () => op.state(first + 1, 'fees', 'adding fee'),
        submitted: (txId) => {
          op.state(first + 1, 'sent', 'submitted');
          op.note(first + 1, `change ${pending.value} ${tokenSymbol(pending.colorHex)} · tx ${shortAddress(txId)}`);
        },
      });
      nowProving('append_inbox_with_evm_k256');
      const r = await appendInboxWithEvmK256(this.surface('', ''), this.device, entry);
      op.done(first + 1, 'accepted');
      await this.store.delete('records', 'pending-change');
      return r.txId;
    } catch (e) {
      throw explain(e);
    } finally {
      onTx({});
    }
  }
}
