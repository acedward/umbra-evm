// Parsing of the values that reach the mock from outside. Each parser returns the stored form or throws InputError.

export class InputError extends Error {}

/** `cft-1`: the cft-client wrapper over OpenZeppelin 0.4.0-alpha.5. `passport-1`: Passport pull request 188 at c20d05d. */
export const KINDS = ['cft-1', 'passport-1'] as const;
export type Kind = (typeof KINDS)[number];

/** 32 bytes as 64 lower-case hex characters, without `0x`. */
export type Hex32 = string;
/** `0x` and 40 lower-case hex characters. */
export type EvmAddress = string;

const HEX32 = /^(?:0x)?([0-9a-fA-F]{64})$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const VIEWING_KEY = /^(?:0x)?([0-9a-fA-F]{1,256})$/;
const DECIMAL = /^[0-9]{1,78}$/;
const MAX_UINT256 = (1n << 256n) - 1n;

export function parseKind(value: unknown): Kind {
  if (typeof value === 'string' && (KINDS as readonly string[]).includes(value)) {
    return value as Kind;
  }
  throw new InputError(`kind must be one of ${KINDS.join(', ')}`);
}

/** A Midnight contract address or token type. */
export function parseHex32(value: unknown, field: string): Hex32 {
  const match = typeof value === 'string' ? HEX32.exec(value) : null;
  if (!match) {
    throw new InputError(`${field} must be 32 bytes of hex`);
  }
  return match[1].toLowerCase();
}

export function parseEvmAddress(value: unknown, field = 'evm address'): EvmAddress {
  if (typeof value !== 'string' || !EVM_ADDRESS.test(value)) {
    throw new InputError(`${field} must be 0x and 40 hex characters`);
  }
  return value.toLowerCase();
}

/** Decision 12 is open, so any hex string up to 128 bytes is accepted. */
export function parseViewingKey(value: unknown): string {
  const match = typeof value === 'string' ? VIEWING_KEY.exec(value) : null;
  if (!match) {
    throw new InputError('viewing key must be hex, at most 256 characters');
  }
  return match[1].toLowerCase();
}

export function parseApiKeyField(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw new InputError('api key must be a non-empty string');
  }
  return value;
}

/** A token amount: a decimal string of a uint256. */
export function parseAmount(value: unknown): bigint {
  if (typeof value !== 'string' || !DECIMAL.test(value)) {
    throw new InputError('amount must be a decimal string');
  }
  const amount = BigInt(value);
  if (amount > MAX_UINT256) {
    throw new InputError('amount must fit in 256 bits');
  }
  return amount;
}

/** MetaMask's `wallet_watchAsset` takes 2 to 11 characters (documented range). */
export function parseSymbol(value: unknown): string {
  if (typeof value !== 'string' || value.length < 2 || value.length > 11) {
    throw new InputError('symbol must be 2 to 11 characters');
  }
  return value;
}

export function parseName(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) {
    throw new InputError('name must be 1 to 64 characters');
  }
  return value;
}

/** MetaMask's `wallet_watchAsset` takes 0 to 36 decimals. */
export function parseDecimals(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 36) {
    throw new InputError('decimals must be an integer from 0 to 36');
  }
  return value;
}
