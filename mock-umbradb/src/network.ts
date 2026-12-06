// The made-up network that MetaMask adds for the mock UmbraDB JSON-RPC.
// No imports: the page bundles this module too.

/** ASCII "UMBR". Not used by any chain in chainid.network's list, so a transaction signed for it is valid nowhere. */
export const CHAIN_ID = 0x554d4252;

/** `eth_chainId` form: 0x-prefixed, lower-case, unpadded. MetaMask compares it as a string. */
export const CHAIN_ID_HEX = `0x${CHAIN_ID.toString(16)}`;

export const CHAIN_NAME = 'Mock UmbraDB (Midnight Preprod)';

/** MetaMask accepts only 18 decimals, and the documented symbol length is 2 to 6 characters. */
export const NATIVE_CURRENCY = { name: 'Mock UmbraDB gas', symbol: 'UMBRA', decimals: 18 } as const;

/** Block 0's time. Block n is the second `GENESIS_TIME_MS / 1000 + n`. */
export const GENESIS_TIME_MS = Date.UTC(2026, 0, 1);

/** Blocks advance with the wall clock, so MetaMask's per-block cache refreshes and a restart never goes back. */
export function blockNumberAt(nowMs: number): number {
  return Math.max(0, Math.floor((nowMs - GENESIS_TIME_MS) / 1000));
}

/** The JSON-RPC method that lists an API key's private tokens. */
export const LIST_TOKENS_METHOD = 'umbradb_listPrivateTokens';
