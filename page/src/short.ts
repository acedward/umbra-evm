// The short forms of the long values the page shows: an address as its first 6 and last 6 characters, a token id as
// its first 4 and last 4. Where the page shows one, the full value is in the element's tooltip and its copy button.

/** The Bech32m data characters (no 1, b, i or o). */
const BECH32 = /^[qpzry9x8gf2tvdw0s3jn54khce6mua7l]+$/;

/**
 * The part of `value` kept in front of the shortened characters: `0x` for a 0x value, the human-readable part and the
 * separator `1` for a Bech32m address (`mn_shield-addr_preprod1`), nothing for a hex string or any other value.
 */
function prefixOf(value: string): string {
  if (/^0x[0-9a-f]+$/i.test(value)) return value.slice(0, 2);
  if (/^[0-9a-f]+$/i.test(value)) return '';
  const separator = value.lastIndexOf('1');
  if (separator > 0 && BECH32.test(value.slice(separator + 1))) return value.slice(0, separator + 1);
  return '';
}

/** `value` as its prefix, then `keep` characters, "...", and the last `keep`; unchanged when that is not shorter. */
export function shorten(value: string, keep: number): string {
  const prefix = prefixOf(value);
  const rest = value.slice(prefix.length);
  return rest.length > keep * 2 + 3 ? `${prefix}${rest.slice(0, keep)}...${rest.slice(-keep)}` : value;
}

/** An address (a Passport account, a contract, an EVM or a Midnight address, a token account id) or a transaction id: 6...6. */
export const shortAddress = (value: string): string => shorten(value, 6);

/** A token id (a shielded token type, or a confidential token's contract address in the balances table): 4...4. */
export const shortTokenId = (value: string): string => shorten(value, 4);
