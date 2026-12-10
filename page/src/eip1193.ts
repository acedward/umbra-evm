// MetaMask (any EIP-1193 provider) as Passport's EvmWallet. The page asks the wallet for the address and for
// signatures only (`eth_requestAccounts`, `eth_accounts`, `personal_sign`, `eth_signTypedData_v4`), plus the wallet
// actions that add an UmbraDB network (the mock's or UmbraDB's), switch to it and watch its tokens. It never asks the
// wallet to send.

import type { EvmWallet } from '../vendor/passport/src/wallet/signer-evm-k256.js';
import type { Eip712TypedData } from '../vendor/passport/src/wallet/evm-k256-codec.js';
import { bytesToHex, hexToBytes } from '../vendor/passport/src/wallet/hex.js';
import { logged } from './log.ts';

export interface Eip1193 {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
  on?(event: string, handler: (...args: unknown[]) => void): void;
}

/** The user said no in the wallet (EIP-1193 code 4001). */
export class WalletRejected extends Error {
  override readonly name = 'WalletRejected';
}

/** The wallet refused a request for another reason, with its error code (4902: it does not know the chain). */
export class WalletFailed extends Error {
  override readonly name = 'WalletFailed';
  constructor(message: string, readonly code: unknown) {
    super(message);
  }
}

export function injectedProvider(): Eip1193 | undefined {
  return (globalThis as { ethereum?: Eip1193 }).ethereum;
}

function rejected(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 4001;
}

async function ask<T>(provider: Eip1193, method: string, params: unknown[] | object | undefined, shown: unknown): Promise<T> {
  return logged('wallet', method, shown, async () => {
    try {
      return (await provider.request(params === undefined ? { method } : { method, params })) as T;
    } catch (e) {
      if (rejected(e)) throw new WalletRejected(`${method}: rejected in the wallet`);
      throw new WalletFailed(`${method}: ${e instanceof Error ? e.message : String((e as { message?: unknown })?.message ?? e)}`, (e as { code?: unknown } | null)?.code);
    }
  }, (v) => [method.startsWith('eth_sign') || method === 'personal_sign' ? 'signed' : 'answered', method === 'eth_requestAccounts' || method === 'eth_accounts' ? v : undefined]);
}

function addressOf(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error('the wallet answered with no valid address');
  return value.toLowerCase();
}

function signatureBytes(value: unknown, method: string): Uint8Array {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{128,130}$/.test(value)) throw new Error(`${method}: the wallet answered with no signature`);
  return hexToBytes(value.slice(2));
}

/** EIP-712 JSON for `eth_signTypedData_v4`: bigints as decimal strings. */
function typedDataJson(typedData: Eip712TypedData): string {
  return JSON.stringify(typedData, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
}

/** Asks the wallet to connect; returns its first account, lower case. */
export async function requestAccount(provider: Eip1193): Promise<string> {
  const accounts = await ask<unknown[]>(provider, 'eth_requestAccounts', undefined, undefined);
  if (!Array.isArray(accounts) || accounts.length === 0) throw new Error('the wallet connected no account');
  return addressOf(accounts[0]);
}

/** The wallet's account as an EvmWallet: the address it was connected with, and its signatures. */
export class InjectedWallet implements EvmWallet {
  readonly addressBytes: Uint8Array;

  constructor(readonly provider: Eip1193, readonly account: string) {
    this.addressBytes = hexToBytes(addressOf(account).slice(2));
  }

  async address(): Promise<Uint8Array> {
    return new Uint8Array(this.addressBytes);
  }

  async personalSign(message: Uint8Array): Promise<Uint8Array> {
    const text = new TextDecoder().decode(message);
    const sig = await ask<string>(this.provider, 'personal_sign', [`0x${bytesToHex(message)}`, this.account], { message: text, account: this.account });
    return signatureBytes(sig, 'personal_sign');
  }

  async signTypedData(typedData: Eip712TypedData): Promise<Uint8Array> {
    const sig = await ask<string>(this.provider, 'eth_signTypedData_v4', [this.account, typedDataJson(typedData)], { account: this.account, primaryType: typedData.primaryType, message: typedData.message });
    return signatureBytes(sig, 'eth_signTypedData_v4');
  }

  /** The other accounts the wallet reports: the addresses a refused signature may be named from. */
  async otherAddresses(): Promise<Uint8Array[]> {
    const accounts = (await this.provider.request({ method: 'eth_accounts' })) as unknown[];
    return (Array.isArray(accounts) ? accounts : [])
      .filter((a): a is string => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) && a.toLowerCase() !== this.account)
      .map((a) => hexToBytes(a.slice(2)));
  }
}

export function walletAction(provider: Eip1193, method: 'wallet_addEthereumChain' | 'wallet_switchEthereumChain' | 'wallet_watchAsset', params: unknown, shown: unknown): Promise<unknown> {
  return ask(provider, method, params as unknown[], shown);
}
