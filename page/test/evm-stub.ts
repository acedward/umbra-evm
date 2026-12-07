// An EIP-1193 wallet for the tests, standing in for MetaMask: a software secp256k1 key (RFC 6979, low S, as MetaMask
// signs) that answers the calls the page makes and records them. Modes:
//
//   normal        signs everything with its key
//   hedged        `personal_sign` with fresh randomness: two signatures of one message differ (an MPC or hedged wallet)
//   other-signer  `eth_signTypedData_v4` signed by another key
//   other-personal  `personal_sign` signed by another key
//   reject-typed  `eth_signTypedData_v4` refused by the user (EIP-1193 code 4001)
//
// The Node tests pass it to the page's modules as the provider; the browser tests reach it through an exposed function
// (`browserStubScript`).

import { SoftwareEvmWallet } from '../vendor/passport/src/wallet/signer-evm-k256.js';
import { bytesToHex, hexToBytes } from '../vendor/passport/src/wallet/hex.js';

export type StubMode = 'normal' | 'hedged' | 'other-signer' | 'other-personal' | 'reject-typed';

export interface StubCall {
  method: string;
  params: unknown;
}

export class StubWallet {
  readonly calls: StubCall[] = [];
  private readonly wallet: SoftwareEvmWallet;
  private readonly hedged: SoftwareEvmWallet;
  private readonly other = SoftwareEvmWallet.generate();
  readonly address: string;

  constructor(sk: bigint, public mode: StubMode = 'normal', public connected = false) {
    this.wallet = new SoftwareEvmWallet(sk);
    this.hedged = new SoftwareEvmWallet(sk, true);
    this.address = `0x${bytesToHex(this.wallet.addressBytes)}`;
  }

  static random(mode: StubMode = 'normal'): StubWallet {
    return new StubWallet(SoftwareEvmWallet.generate().sk, mode);
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  async request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
    this.calls.push({ method, params });
    const p = (params ?? []) as unknown[];
    switch (method) {
      case 'eth_requestAccounts':
        this.connected = true;
        return [this.address];
      case 'eth_accounts':
        return this.connected ? [this.address] : [];
      case 'eth_chainId':
        return '0x1';
      case 'personal_sign': {
        const message = hexToBytes(String(p[0]).replace(/^0x/, ''));
        const signer = this.mode === 'hedged' ? this.hedged : this.mode === 'other-personal' ? this.other : this.wallet;
        return `0x${bytesToHex(await signer.personalSign(message))}`;
      }
      case 'eth_signTypedData_v4': {
        if (this.mode === 'reject-typed') throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
        const typedData = JSON.parse(String(p[1]));
        const signer = this.mode === 'other-signer' ? this.other : this.wallet;
        return `0x${bytesToHex(await signer.signTypedData(typedData))}`;
      }
      case 'wallet_addEthereumChain':
      case 'wallet_switchEthereumChain':
        return null;
      case 'wallet_watchAsset':
        return true;
      default:
        throw Object.assign(new Error(`the stub does not answer ${method}`), { code: 4200 });
    }
  }

  /** The answer the browser side of the stub turns back into a result or an EIP-1193 error. */
  async answer(method: string, paramsJson: string): Promise<string> {
    try {
      return JSON.stringify({ ok: true, result: await this.request({ method, params: JSON.parse(paramsJson) }) });
    } catch (e) {
      const err = e as { code?: number; message?: string };
      return JSON.stringify({ ok: false, error: { code: err.code ?? -32603, message: err.message ?? String(e) } });
    }
  }
}

/**
 * The page side: `window.ethereum` forwarding to the exposed function `__evmRequest`. A test emits a wallet event
 * (`accountsChanged`, for example) with `window.__evmEmit(event, payload)`.
 */
export const browserStubScript = `
const listeners = {};
window.ethereum = {
  isMetaMask: true,
  async request({ method, params }) {
    const r = JSON.parse(await window.__evmRequest(method, JSON.stringify(params ?? null)));
    if (r.ok) return r.result;
    throw Object.assign(new Error(r.error.message), { code: r.error.code });
  },
  on(event, listener) {
    (listeners[event] ??= []).push(listener);
  },
  removeListener(event, listener) {
    listeners[event] = (listeners[event] ?? []).filter((l) => l !== listener);
  },
};
window.__evmEmit = (event, payload) => (listeners[event] ?? []).forEach((l) => l(payload));
`;
