// Parsing of the values that reach the mock from outside. Each parser returns the stored form or throws InputError.

export class InputError extends Error {}

/** `cft`: a confidential token on OpenZeppelin's ConfidentialFungibleToken (UmbraCft). `passport`: the Passport account. */
export type KindFamily = 'cft' | 'passport';

/**
 * A registration's kind, `<family>-<version>`, kept as written. The version names the contract build, so the real
 * module can pick its decoder: a release version (`0.4.0-alpha.5`, `v1.2.3`, Passport's `v15`) or a commit (7 to 40
 * lower-case hex characters, e.g. `passport-c20d05d`, `cft-5442686`). The mock does not check that the build exists.
 */
export type Kind = `${KindFamily}-${string}`;

/** 32 bytes as 64 lower-case hex characters, without `0x`. */
export type Hex32 = string;
/** `0x` and 40 lower-case hex characters. */
export type EvmAddress = string;

const HEX32 = /^(?:0x)?([0-9a-fA-F]{64})$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const VIEWING_KEY = /^(?:0x)?([0-9a-fA-F]{1,256})$/;
const DECIMAL = /^[0-9]{1,78}$/;
const MAX_UINT256 = (1n << 256n) - 1n;
const KIND = /^(cft|passport)-(.+)$/;
/** An optional `v`, one to three numbers without leading zeros, then SemVer's pre-release and build parts. */
const RELEASE_VERSION =
  /^v?(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){0,2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
/** Lower case only, as git and GitHub write commits, so one build has one spelling. */
const COMMIT = /^[0-9a-f]{7,40}$/;
const MAX_VERSION_LENGTH = 64;

export function parseKind(value: unknown): Kind {
  const version = typeof value === 'string' ? KIND.exec(value)?.[2] : undefined;
  if (
    version === undefined ||
    version.length > MAX_VERSION_LENGTH ||
    !(RELEASE_VERSION.test(version) || COMMIT.test(version))
  ) {
    throw new InputError(
      'kind must be cft-<version> or passport-<version>, the version a release version (0.4.0-alpha.5, v1.2.3) ' +
        'or a commit of 7 to 40 lower-case hex characters',
    );
  }
  return value as Kind;
}

/** Splits a kind that `parseKind` accepted at its first `-`. */
export function kindParts(kind: Kind): { family: KindFamily; version: string } {
  const dash = kind.indexOf('-');
  return { family: kind.slice(0, dash) as KindFamily, version: kind.slice(dash + 1) };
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

/** A viewing key: any hex string up to 128 bytes, with or without 0x; returned in lower case without 0x. */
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
