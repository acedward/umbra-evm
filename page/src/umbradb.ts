// The mock UmbraDB: an API key, the registrations, the amounts the page reads from the chain, and the two EVM wallet
// actions that show them in MetaMask (add the network, watch the tokens). The page registers its Passport account as
// `passport-c20d05d` (the Passport source commit whose ledger layout the account has) and its confidential token
// account as `cft-5442686` (the commit that adds the UmbraCft contract, `umbra-cft/`, whose tokens the page uses).

import {
  addEthereumChainParams,
  rpcUrlFor,
  switchEthereumChainParams,
  watchAssetParams,
} from '../../mock-umbradb/src/metamask.ts';
import { CHAIN_ID_HEX, LIST_TOKENS_METHOD } from '../../mock-umbradb/src/network.ts';
import { walletAction, type Eip1193 } from './eip1193.ts';
import { logged } from './log.ts';
import type { PageStore } from './storage.ts';

export const PASSPORT_KIND = 'passport-c20d05d';
export const CFT_KIND = 'cft-5442686';
export type RegistrationKind = typeof PASSPORT_KIND | typeof CFT_KIND;

/**
 * Why UmbraDB and MetaMask cannot show a token with these fields (`wallet_watchAsset` takes a symbol of 2 to 11
 * characters and 0 to 36 decimals), or undefined when they can.
 */
export function tokenFieldsProblem(t: { name: string; symbol: string; decimals: number }): string | undefined {
  if (t.name.length < 1 || t.name.length > 64) return 'its name is not 1 to 64 characters';
  if (t.symbol.length < 2 || t.symbol.length > 11) return 'its symbol is not 2 to 11 characters';
  if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 36) return 'its decimals are not 0 to 36';
  return undefined;
}

export interface PrivateToken {
  address: string;
  kind: string;
  contractAddress: string;
  tokenType: string | null;
  name: string;
  symbol: string;
  decimals: number;
  evmAddress: string;
}

export interface AmountEntry {
  /** The Passport token type; null for a CFT account, which holds one token. */
  tokenType: string | null;
  amount: string;
  name: string;
  symbol: string;
  decimals: number;
}

interface UmbraRecord {
  /** The UmbraDB URL the key was issued by. */
  url: string;
  apiKey: string;
  /** `<kind>:<contract address>` of the registrations made with this key. */
  registered: string[];
}

async function post<T>(base: string, path: string, body: unknown, shown: unknown, what: string): Promise<T> {
  return logged('umbra', `POST ${new URL(base).host}${path}`, shown, async () => {
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const json = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new Error(`${what}: ${res.status} ${json.error ?? res.statusText}`);
    return json;
  });
}

export class UmbraDb {
  constructor(readonly base: string, private readonly store: PageStore) {}

  private async record(): Promise<UmbraRecord | undefined> {
    const r = await this.store.record<UmbraRecord>('umbradb');
    return r?.url === this.base ? r : undefined;
  }

  /** The API key this page holds for this UmbraDB, issued on first use. */
  async apiKey(): Promise<string> {
    const r = await this.record();
    if (r) return r.apiKey;
    const { apiKey } = await post<{ apiKey: string }>(this.base, '/api-keys', {}, undefined, 'API key');
    await this.store.setRecord('umbradb', { url: this.base, apiKey, registered: [] } satisfies UmbraRecord);
    return apiKey;
  }

  /** The registration `[kind, contract address, viewing key, api key, evm address]`, once per account. */
  async register(kind: RegistrationKind, contractAddress: string, viewingKeyHex: string, evmAddress: string): Promise<void> {
    const apiKey = await this.apiKey();
    const r = (await this.record())!;
    const id = `${kind}:${contractAddress}`;
    if (r.registered.includes(id)) return;
    await post(this.base, '/registrations', [kind, contractAddress, viewingKeyHex, apiKey, evmAddress],
      [kind, contractAddress, '(viewing key)', '(api key)', evmAddress], 'registration');
    await this.store.setRecord('umbradb', { ...r, registered: [...r.registered, id] } satisfies UmbraRecord);
  }

  /** The mock-only amounts route: what the page read from the chain, one entry per token type (one for a CFT). */
  async postAmounts(kind: RegistrationKind, contractAddress: string, viewingKeyHex: string, tokens: AmountEntry[]): Promise<void> {
    await post(this.base, '/mock/amounts', { kind, contractAddress, viewingKey: viewingKeyHex, tokens },
      { kind, contractAddress, viewingKey: '(viewing key)', tokens }, 'amounts');
  }

  rpcUrl(apiKey: string): string {
    return rpcUrlFor(this.base, apiKey);
  }

  /** `umbradb_listPrivateTokens` for the wallet address. */
  async listTokens(evmAddress: string): Promise<PrivateToken[]> {
    const apiKey = await this.apiKey();
    return logged('umbra', LIST_TOKENS_METHOD, { params: [evmAddress] }, async () => {
      const res = await fetch(this.rpcUrl(apiKey), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: LIST_TOKENS_METHOD, params: [evmAddress] }),
      });
      const body = (await res.json()) as { result?: PrivateToken[]; error?: { message: string } };
      if (body.error) throw new Error(`${LIST_TOKENS_METHOD}: ${body.error.message}`);
      return body.result ?? [];
    }, (list) => [`${list.length} tokens`, list.map((t) => ({ symbol: t.symbol, address: t.address }))]);
  }

  /** MetaMask: add the mock's network (the RPC URL carries this page's API key). */
  async addNetwork(provider: Eip1193): Promise<void> {
    const params = addEthereumChainParams(this.rpcUrl(await this.apiKey()));
    await walletAction(provider, 'wallet_addEthereumChain', params, [{ ...params[0], rpcUrls: ['(UmbraDB URL with this page\'s API key)'] }]);
  }

  /** MetaMask: switch to the mock's network, then watch every private token listed for the wallet address. */
  async watchTokens(provider: Eip1193, evmAddress: string, each: (t: PrivateToken) => void = () => {}): Promise<PrivateToken[]> {
    await walletAction(provider, 'wallet_switchEthereumChain', switchEthereumChainParams(), { chainId: CHAIN_ID_HEX });
    const tokens = await this.listTokens(evmAddress);
    for (const t of tokens) {
      const params = watchAssetParams(t);
      await walletAction(provider, 'wallet_watchAsset', params, params);
      each(t);
    }
    return tokens;
  }
}
