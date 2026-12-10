// The `params` the page passes to MetaMask's `ethereum.request` to add the mock's network and watch a private token.
// Browser-safe: no Node imports.
//
//   await ethereum.request({ method: 'wallet_addEthereumChain', params: addEthereumChainParams(rpcUrlFor(base, key)) });
//   await ethereum.request({ method: 'wallet_switchEthereumChain', params: switchEthereumChainParams() });
//   for (const token of tokens)  // from umbradb_listPrivateTokens
//     await ethereum.request({ method: 'wallet_watchAsset', params: watchAssetParams(token) });

import { CHAIN_ID_HEX, CHAIN_NAME, NATIVE_CURRENCY } from './network.ts';

export interface AddEthereumChainParameter {
  chainId: string;
  chainName: string;
  nativeCurrency: { name: string; symbol: string; decimals: number };
  rpcUrls: string[];
}

export interface WatchAssetParameter {
  type: 'ERC20';
  options: { address: string; symbol: string; decimals: number; image?: string; name?: string };
}

/** MetaMask accepts an RPC URL that is https, or whose host is `localhost` or `127.0.0.1`. */
function isAcceptedRpcUrl(url: URL): boolean {
  return url.protocol === 'https:' || url.hostname === 'localhost' || url.hostname === '127.0.0.1';
}

/** The JSON-RPC URL MetaMask stores for the network: the mock's base URL with the API key. */
export function rpcUrlFor(baseUrl: string, apiKey: string): string {
  const url = new URL(baseUrl);
  if (!isAcceptedRpcUrl(url)) {
    throw new Error('MetaMask accepts an https RPC URL, or one on localhost or 127.0.0.1');
  }
  if (apiKey.length === 0) {
    throw new Error('an api key is required');
  }
  url.pathname = '/';
  url.search = '';
  url.hash = '';
  url.searchParams.set('api-key', apiKey);
  return url.toString();
}

/** `params` of `wallet_addEthereumChain` (EIP-3085). */
export function addEthereumChainParams(rpcUrl: string): [AddEthereumChainParameter] {
  if (!isAcceptedRpcUrl(new URL(rpcUrl))) {
    throw new Error('MetaMask accepts an https RPC URL, or one on localhost or 127.0.0.1');
  }
  return [{ chainId: CHAIN_ID_HEX, chainName: CHAIN_NAME, nativeCurrency: { ...NATIVE_CURRENCY }, rpcUrls: [rpcUrl] }];
}

/** `params` of `wallet_switchEthereumChain` (EIP-3326). `wallet_watchAsset` adds a token on the current network. */
export function switchEthereumChainParams(): [{ chainId: string }] {
  return [{ chainId: CHAIN_ID_HEX }];
}

/**
 * `params` of `wallet_watchAsset` (EIP-747) for one private token, as `umbradb_listPrivateTokens` (or UmbraDB's
 * `holdings-evm-rpc/v1/tokens`) lists it. `name` is not in EIP-747 or MetaMask's API spec, but MetaMask 13.60.0 shows
 * the name given here and never calls the token's `name()` (tried on Midnight Preview, 2026-12-10): without it, MetaMask
 * shows only the symbol.
 */
export function watchAssetParams(token: { address: string; symbol: string; decimals: number; image?: string; name?: string }): WatchAssetParameter {
  if (!/^0x[0-9a-fA-F]{40}$/.test(token.address)) {
    throw new Error('a token address is 0x and 40 hex characters');
  }
  if (token.symbol.length < 2 || token.symbol.length > 11) {
    throw new Error('MetaMask takes a token symbol of 2 to 11 characters');
  }
  if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 36) {
    throw new Error('MetaMask takes token decimals from 0 to 36');
  }
  const options: WatchAssetParameter['options'] = { address: token.address, symbol: token.symbol, decimals: token.decimals };
  if (token.image !== undefined) options.image = token.image;
  if (token.name !== undefined && token.name !== '') options.name = token.name;
  return { type: 'ERC20', options };
}
