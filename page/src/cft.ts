// The confidential token (CftToken: OpenZeppelin's ConfidentialFungibleToken with one minter and MIP-0018 metadata) of
// one MetaMask address: the token-key request, deploying a token or using one, and the account's calls (register,
// mint, sweep, transfer). Every transaction is built here, proved by the user's proof server and balanced and
// submitted by the relay (providers.ts); MetaMask signs only the token-key request.
//
// The page keeps, in the address's IndexedDB records:
//   cft-keys             the account's two witness secrets (derived again from a signature in a new profile)
//   cft-token            the token in use: address, network, name, symbol, decimals, minter, deployment transactions
//   cft-known:<address>  the amounts last read, tried first by the next read

import { CompiledContract } from '@midnight-ntwrk/compact-js';
import { ContractState } from '@midnight-ntwrk/compact-runtime';
import { deployContract, findDeployedContract } from '@midnight-ntwrk/midnight-js-contracts';
import * as CftModule from 'cft-managed/contract/index.js';
import type { Ledger } from 'cft-managed/contract/index.js';

import { bytesToHex, hexToBytes } from '../vendor/passport/src/wallet/hex.js';
import { latestContractAction } from './chain.ts';
import { accountWithKey, ciphertextKey, decryptToPoint, discreteLog, readAmounts, scalarOf, type Ciphertext } from './cft/crypto.ts';
import { accountIdOf, requestSecrets, viewingKeyOf, type CftSecrets } from './cft/keys.ts';
import { formatAmount } from './cft/amounts.ts';
import { fieldsProblem, metadataPayload, type TokenFields } from './cft/mip0018.ts';
import type { InjectedWallet } from './eip1193.ts';
import { logMark } from './log.ts';
import { PageError, explain, preflight, short, type Op } from './passport.ts';
import { nowProving, onTx, pageProviders, zkBase, type PageProviders } from './providers.ts';
import type { Settings } from './settings.ts';
import { indexedDbPrivateStateProvider, type PageStore } from './storage.ts';

const { Contract, ledger } = CftModule;
const PRIVATE_STATE_ID = 'cft';

interface KeysRecord {
  network: string;
  skHex: string;
  ekHex: string;
}

export interface TokenRecord {
  address: string;
  network: string;
  name: string;
  symbol: string;
  decimals: number;
  /** The minter's account id (hex). */
  minter: string;
  deployTx?: string;
  metadataTx?: string;
  /** The `publishMetadata` transaction's hash, where its MIP-0018 event is. */
  metadataTxHash?: string;
}

interface KnownRecord {
  registered: boolean;
  spendable?: string;
  pending?: string;
}

const cleanHex32 = (text: string): string | undefined => {
  const h = text.trim().replace(/^0x/, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(h) ? h : undefined;
};

export class CftSession {
  secrets?: CftSecrets;
  token?: TokenRecord;
  /** Whether the account is registered with the token, as last read. */
  registered = false;
  /** The amounts as last read: null when past the page's 2^32 search. */
  spendable: bigint | null = null;
  pending: bigint | null = null;
  /** The token's callable handle, once found or deployed in this session. */
  private found?: any;
  /** Plaintexts of balance ciphertexts read in this session, for `wit_PlaintextBalance`. */
  private readonly plaintexts = new Map<string, bigint>();
  private readonly pp: PageProviders;

  private constructor(
    readonly store: PageStore,
    readonly wallet: InjectedWallet,
    readonly settings: Settings,
  ) {
    // Its own private-state provider: the token's maintenance key is kept, and the Passport deployment record is not touched.
    this.pp = pageProviders(settings, indexedDbPrivateStateProvider(store), 'cft');
  }

  static async open(store: PageStore, wallet: InjectedWallet, settings: Settings): Promise<CftSession> {
    const c = new CftSession(store, wallet, settings);
    await c.restoreFromRecords();
    return c;
  }

  get networkId(): string {
    return this.settings.networkId;
  }

  /** The account id senders pay to, once the token-key request is signed. */
  get accountId(): string | undefined {
    return this.secrets ? accountIdOf(this.secrets.sk) : undefined;
  }

  get isMinter(): boolean {
    return this.token !== undefined && this.accountId === this.token.minter;
  }

  /** The viewing key UmbraDB takes (the ElGamal scalar): it decrypts the amounts and cannot spend. */
  viewingKey(): string {
    if (!this.secrets) throw new Error('no token keys');
    return viewingKeyOf(this.secrets.ek);
  }

  /** The keys, the token and its last read amounts from this browser's records: no signature, no request. */
  private async restoreFromRecords(): Promise<void> {
    const keys = await this.store.record<KeysRecord>('cft-keys');
    if (keys?.network === this.networkId) this.secrets = { sk: hexToBytes(keys.skHex), ek: hexToBytes(keys.ekHex) };
    const token = await this.store.record<TokenRecord>('cft-token');
    if (token?.network !== this.networkId) return;
    this.token = token;
    const known = await this.known();
    this.registered = known.registered;
    this.spendable = known.spendable === undefined ? null : BigInt(known.spendable);
    this.pending = known.pending === undefined ? null : BigInt(known.pending);
  }

  private async known(): Promise<KnownRecord> {
    return (await this.store.record<KnownRecord>(`cft-known:${this.token!.address}`)) ?? { registered: false };
  }

  private async saveKnown(k: KnownRecord): Promise<void> {
    await this.store.setRecord(`cft-known:${this.token!.address}`, k);
  }

  /** Step `i`: the token-key request, once per address and network. */
  private async ensureSecrets(op: Op, i: number): Promise<void> {
    if (this.secrets) {
      op.skip(i, 'signed before');
      return;
    }
    op.state(i, 'signing', 'signing');
    const secrets = await requestSecrets(this.wallet, this.networkId);
    await this.store.setRecord('cft-keys', { network: this.networkId, skHex: bytesToHex(secrets.sk), ekHex: bytesToHex(secrets.ek) } satisfies KeysRecord);
    this.secrets = secrets;
    op.note(i, `your token account ${short(this.accountId!)}`);
    op.done(i, 'signed');
  }

  private compiled() {
    const secrets = (): CftSecrets => {
      if (!this.secrets) throw new Error('no token keys');
      return this.secrets;
    };
    type Ctx = { privateState: Record<string, never> };
    const witnesses = {
      wit_ConfidentialTokenSK: ({ privateState }: Ctx) => [privateState, secrets().sk],
      wit_ConfidentialTokenEK: ({ privateState }: Ctx) => [privateState, secrets().ek],
      wit_MinterSK: ({ privateState }: Ctx) => [privateState, secrets().sk],
      wit_PlaintextBalance: ({ privateState }: Ctx, ct: Ciphertext) => [privateState, this.plaintextOf(ct)],
      // Fresh for every call: a repeated seed repeats the encryption randomness and leaks amounts.
      wit_RandomnessSeed: ({ privateState }: Ctx) => [privateState, globalThis.crypto.getRandomValues(new Uint8Array(32))],
    };
    return CompiledContract.make('CftToken', Contract).pipe(
      CompiledContract.withWitnesses(witnesses as never),
      CompiledContract.withCompiledFileAssets(zkBase('cft')),
    );
  }

  /** `wit_PlaintextBalance`: the amount last read for this ciphertext, else decrypted and searched. */
  private plaintextOf(ct: Ciphertext): bigint {
    const known = this.plaintexts.get(ciphertextKey(ct));
    if (known !== undefined) return known;
    const v = discreteLog(decryptToPoint(ct, scalarOf(this.secrets!.ek)));
    if (v === null) throw new PageError('Your token balance is above what this page can read (2^32 base units), so it cannot be spent here.');
    return v;
  }

  private async ledgerState(address: string): Promise<Ledger> {
    const read = await this.pp.providers.publicDataProvider.queryContractState(address);
    if (!read) throw new PageError(`There is no contract at ${short(address)} on ${this.networkId}.`);
    return ledger(read.contractState.deserialize({ v9: ContractState }).data);
  }

  private async contract(): Promise<any> {
    if (!this.found) {
      this.found = await findDeployedContract(this.pp.providers, {
        compiledContract: this.compiled(),
        contractAddress: this.token!.address,
        privateStateId: PRIVATE_STATE_ID,
        initialPrivateState: {},
      } as never);
    }
    return this.found;
  }

  private async setToken(token: TokenRecord): Promise<void> {
    await this.store.setRecord('cft-token', token);
    this.token = token;
    this.registered = false;
    this.spendable = null;
    this.pending = null;
  }

  /**
   * Story 3, scenario 1: the token-key request, the deployment with this account as the only minter, then the MIP-0018
   * metadata. Steps: 0 signature, 1 deployment, 2 metadata.
   */
  async deploy(fields: TokenFields, op: Op): Promise<TokenRecord> {
    const problem = fieldsProblem(fields);
    if (problem) throw new PageError(problem);
    const payload = metadataPayload(fields);
    try {
      await preflight(this.settings, true);
      await this.ensureSecrets(op, 0);
      logMark(`Deploy ${fields.symbol}`);
      onTx({
        proving: () => op.state(1, 'proving', 'building'),
        balanced: () => op.state(1, 'fees', 'adding fee'),
        submitted: (txId) => {
          op.state(1, 'sent', 'submitted');
          op.note(1, `you are its only minter · tx ${short(txId)}`);
        },
      });
      nowProving('deployment (no circuit proof)');
      op.state(1, 'fees', 'building');
      const deployed = (await deployContract(this.pp.providers, {
        compiledContract: this.compiled(),
        args: [fields.name, fields.symbol, BigInt(fields.decimals), hexToBytes(this.accountId!)],
        privateStateId: PRIVATE_STATE_ID,
        initialPrivateState: {},
      } as never)) as any;
      const address = String(deployed.contractAddress);
      op.done(1, 'accepted');
      const token: TokenRecord = {
        address,
        network: this.networkId,
        ...fields,
        minter: this.accountId!,
        deployTx: deployed.deployTxData.public.txId,
      };
      await this.setToken(token);
      await this.saveKnown({ registered: false });
      this.found = deployed;

      onTx({
        proving: () => op.state(2, 'proving', 'proving'),
        balanced: () => op.state(2, 'fees', 'adding fee'),
        submitted: (txId) => {
          op.state(2, 'sent', 'submitted');
          op.note(2, `${fields.name} · ${fields.symbol} · ${fields.decimals} decimals · tx ${short(txId)}`);
        },
      });
      nowProving('publishMetadata');
      op.state(2, 'proving', 'building');
      const published = await deployed.callTx.publishMetadata(payload);
      op.done(2, 'accepted');
      const done = { ...token, metadataTx: published.public.txId, metadataTxHash: published.public.txHash };
      await this.setToken(done);
      return done;
    } catch (e) {
      throw explain(e);
    } finally {
      onTx({});
    }
  }

  /** Story 3, scenario 4: a token found by its address, then the token-key request. Steps: 0 read, 1 signature. */
  async use(address: string, op: Op): Promise<TokenRecord> {
    const clean = cleanHex32(address);
    if (!clean) throw new PageError('A token contract address is 64 hex characters.');
    try {
      op.state(0, 'reading', 'reading');
      // midnight-js waits for a deployment that has not happened yet: an address the indexer does not know is refused here.
      if (!(await latestContractAction(clean))) throw new PageError(`There is no contract at that address on ${this.networkId}. Nothing was signed.`);
      const l = await this.ledgerState(clean);
      const token: TokenRecord = {
        address: clean,
        network: this.networkId,
        name: l.CFT__name,
        symbol: l.CFT__symbol,
        decimals: Number(l.CFT__decimals),
        minter: bytesToHex(l.minter),
      };
      this.found = undefined;
      await this.setToken(token);
      await this.contract();
      op.note(0, `${token.name} · ${token.symbol} · ${token.decimals} decimals`);
      op.done(0, 'found');
      await this.ensureSecrets(op, 1);
      return token;
    } catch (e) {
      throw explain(e);
    }
  }

  /** The account's amounts from the chain, the last known ones tried first. */
  async read(): Promise<void> {
    if (!this.token || !this.secrets) return;
    const l = await this.ledgerState(this.token.address);
    const s = scalarOf(this.secrets.ek);
    const account = accountWithKey(l, s);
    if (!account) {
      this.registered = false;
      this.spendable = null;
      this.pending = null;
      await this.saveKnown({ registered: false });
      return;
    }
    const known = await this.known();
    const a = readAmounts(l, account, s, {
      spendable: known.spendable === undefined ? undefined : BigInt(known.spendable),
      pending: known.pending === undefined ? undefined : BigInt(known.pending),
    });
    if (a.spendable !== null) this.plaintexts.set(ciphertextKey(a.spendableCt), a.spendable);
    this.registered = true;
    this.spendable = a.spendable;
    this.pending = a.pending;
    await this.saveKnown({ registered: true, spendable: a.spendable?.toString(), pending: a.pending?.toString() });
  }

  /** One call of the account: proof by the user's proof server, fee and submission by the relay. Step `i`. */
  private async call(op: Op, i: number, circuit: string, note: string, run: (c: any) => Promise<{ public: { txId: string } }>): Promise<string> {
    try {
      await preflight(this.settings, true);
      const c = await this.contract();
      logMark(`${circuit} on ${short(this.token!.address)}`);
      onTx({
        proving: () => op.state(i, 'proving', 'proving'),
        balanced: () => op.state(i, 'fees', 'adding fee'),
        submitted: (txId) => {
          op.state(i, 'sent', 'submitted');
          op.note(i, `${note} · tx ${short(txId)}`);
        },
      });
      nowProving(circuit);
      op.state(i, 'proving', 'building');
      const r = await run(c);
      op.done(i, 'accepted');
      return r.public.txId;
    } catch (e) {
      throw explain(e);
    } finally {
      onTx({});
    }
  }

  private requireToken(): TokenRecord {
    if (!this.token || !this.secrets) throw new PageError('Deploy or use a token first.');
    return this.token;
  }

  /** Whether `account` (hex) is registered with the token, read from the chain. */
  private async isRegistered(account: string): Promise<boolean> {
    return (await this.ledgerState(this.token!.address)).CFT__encryptionKeys.member(hexToBytes(account));
  }

  /** Story 3, scenario 2: `register`. Step 0. */
  async register(op: Op): Promise<string | undefined> {
    this.requireToken();
    if (await this.isRegistered(this.accountId!)) {
      op.skip(0, 'already registered');
      return undefined;
    }
    const txId = await this.call(op, 0, 'register', 'your token account', (c) => c.callTx.register());
    await this.saveKnown({ registered: true, spendable: '0', pending: '0' });
    return txId;
  }

  /** `mint` to an account id (default: this account). Minter only. Step 0. */
  async mint(amount: bigint, to: string | undefined, op: Op): Promise<string> {
    const token = this.requireToken();
    if (!this.isMinter) throw new PageError(`Only the token's minter (${short(token.minter)}) can mint. Nothing was proved or submitted.`);
    const recipient = to?.trim() ? cleanHex32(to) : this.accountId!;
    if (!recipient) throw new PageError('A token account id is 64 hex characters.');
    if (!(await this.isRegistered(recipient))) throw new PageError('That token account is not registered with this token. Nothing was proved or submitted.');
    const txId = await this.call(op, 0, 'mint', `${formatAmount(amount, token.decimals)} ${token.symbol} to ${recipient === this.accountId ? 'you' : short(recipient)}`, (c) => c.callTx.mint(hexToBytes(recipient), amount));
    if (recipient === this.accountId && this.pending !== null) await this.saveKnown({ ...(await this.known()), pending: (this.pending + amount).toString() });
    return txId;
  }

  /** Claim: `sweep` moves the incoming amount into the spendable one. Step 0. */
  async sweep(op: Op): Promise<string> {
    const token = this.requireToken();
    if (!this.registered) throw new PageError('Register first.');
    const txId = await this.call(op, 0, 'sweep', `${formatAmount(this.pending ?? 0n, token.decimals)} ${token.symbol} become spendable`, (c) => c.callTx.sweep());
    if (this.spendable !== null && this.pending !== null) await this.saveKnown({ registered: true, spendable: (this.spendable + this.pending).toString(), pending: '0' });
    return txId;
  }

  /** Send: `transfer` to a registered account id; it arrives as the recipient's incoming amount. Step 0. */
  async transfer(to: string, amount: bigint, op: Op): Promise<string> {
    const token = this.requireToken();
    const recipient = cleanHex32(to);
    if (!recipient) throw new PageError('A token account id is 64 hex characters.');
    if (recipient === this.accountId) throw new PageError('That is your own token account. Nothing was proved or submitted.');
    if (this.spendable === null || amount > this.spendable) {
      throw new PageError(`You can send up to ${formatAmount(this.spendable ?? 0n, token.decimals)} ${token.symbol}.${this.pending ? ' Claim the incoming amount first.' : ''}`);
    }
    if (!(await this.isRegistered(recipient))) throw new PageError('That token account is not registered with this token. Nothing was proved or submitted.');
    const before = this.spendable;
    const txId = await this.call(op, 0, 'transfer', `${formatAmount(amount, token.decimals)} ${token.symbol} to ${short(recipient)}`, (c) => c.callTx.transfer(hexToBytes(recipient), amount));
    await this.saveKnown({ ...(await this.known()), spendable: (before - amount).toString() });
    return txId;
  }
}
