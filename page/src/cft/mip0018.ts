// The MIP-0018 token metadata a CftToken publishes after its deployment (`publishMetadata(payload: Bytes<256>)` emits
// it as one Misc event named "mip-0018:token-metadata[v1]").
//
// Payload (256 bytes): domainSep (32) || kind (1) || records || zero padding, each record
// keyLen (1) || key || valType (1) || valLen (1) || value. The page writes the three common fields:
//
//   name      valType 1 (UTF-8), 1 to 64 characters
//   symbol    valType 1 (UTF-8), 2 to 11 characters (MetaMask's `wallet_watchAsset` range, inside the MIP's 1 to 12)
//   decimals  valType 2 (unsigned integer, little-endian), one byte (`Uint<8>`)
//
// kind 3 (a contract's own token) and domainSep pad(32, "cft-client:token"), the one token of a CftToken contract.

export const PAYLOAD_SIZE = 256;
export const KIND_CONTRACT_TOKEN = 3;
const HEADER_SIZE = 33;
const VAL_UTF8 = 1;
const VAL_UINT = 2;

function padded(text: string): Uint8Array {
  const out = new Uint8Array(32);
  out.set(new TextEncoder().encode(text));
  return out;
}

/** The event's name, `pad(32, "mip-0018:token-metadata[v1]")`. */
export const EVENT_NAME = padded('mip-0018:token-metadata[v1]');
/** The token identity's domain separator. */
export const TOKEN_DOMAIN = padded('cft-client:token');

/** Characters as the MIP counts them: grapheme clusters. */
export const characterCount = (text: string): number =>
  Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)).length;

export interface TokenFields {
  name: string;
  symbol: string;
  decimals: number;
}

/** Why the fields cannot be published, or undefined when they can. */
export function fieldsProblem(f: TokenFields): string | undefined {
  const name = characterCount(f.name);
  const symbol = characterCount(f.symbol);
  if (name < 1 || name > 64 || f.name.trim() !== f.name) return 'A name is 1 to 64 characters, without spaces at either end.';
  if (symbol < 2 || symbol > 11 || /\s/.test(f.symbol)) return 'A symbol is 2 to 11 characters, without spaces.';
  if (!Number.isInteger(f.decimals) || f.decimals < 0 || f.decimals > 18) return 'Decimals is a whole number from 0 to 18.';
  return undefined;
}

/** The 256-byte payload of the three common fields. */
export function metadataPayload(f: TokenFields): Uint8Array {
  const problem = fieldsProblem(f);
  if (problem) throw new Error(problem);
  const text = new TextEncoder();
  const records: [string, number, Uint8Array][] = [
    ['name', VAL_UTF8, text.encode(f.name)],
    ['symbol', VAL_UTF8, text.encode(f.symbol)],
    ['decimals', VAL_UINT, Uint8Array.of(f.decimals)],
  ];
  const out = new Uint8Array(PAYLOAD_SIZE);
  out.set(TOKEN_DOMAIN, 0);
  out[32] = KIND_CONTRACT_TOKEN;
  let at = HEADER_SIZE;
  for (const [key, valType, value] of records) {
    const k = text.encode(key);
    if (value.length > 255) throw new Error(`${key}: at most 255 bytes`);
    if (at + 3 + k.length + value.length > PAYLOAD_SIZE) throw new Error('The name and symbol do not fit in the 256-byte metadata.');
    out[at] = k.length;
    out.set(k, at + 1);
    out[at + 1 + k.length] = valType;
    out[at + 2 + k.length] = value.length;
    out.set(value, at + 3 + k.length);
    at += 3 + k.length + value.length;
  }
  return out;
}
