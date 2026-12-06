// In-memory state: API keys, registrations (with their viewing keys) and the amounts the client service posts.
// Nothing is written to disk; a restart forgets everything.

import { createHash, randomBytes } from 'node:crypto';
import { InputError, kindParts, type EvmAddress, type Hex32, type Kind } from './values.ts';

export interface Registration {
  kind: Kind;
  contractAddress: Hex32;
  viewingKey: string;
  apiKey: string;
  evmAddress: EvmAddress;
}

/** A CFT contract, or one token type held by a Passport account. */
export interface PrivateToken {
  address: EvmAddress;
  kind: Kind;
  contractAddress: Hex32;
  /** Null for a CFT: the contract is the token. */
  tokenType: Hex32 | null;
  name: string;
  symbol: string;
  decimals: number;
}

export interface PostedAmount {
  tokenType: Hex32 | null;
  amount: bigint;
  name: string;
  symbol: string;
  decimals: number;
}

export class UnknownApiKeyError extends Error {}

const TOKEN_ADDRESS_TAG = 'mock-umbradb:token:v1';

/** The last 20 bytes of SHA-256(tag ‖ contract address ‖ token type), the token type being empty for a CFT. */
export function tokenAddress(contractAddress: Hex32, tokenType: Hex32 | null): EvmAddress {
  const hash = createHash('sha256').update(TOKEN_ADDRESS_TAG).update(Buffer.from(contractAddress, 'hex'));
  if (tokenType !== null) {
    hash.update(Buffer.from(tokenType, 'hex'));
  }
  return `0x${hash.digest('hex').slice(24)}`;
}

/** The account whose balances a viewing key reveals; the real module would compute them from the chain. */
function accountKey(kind: Kind, contractAddress: Hex32, viewingKey: string): string {
  return `${kind}|${contractAddress}|${viewingKey}`;
}

export class Store {
  readonly #apiKeys = new Set<string>();
  readonly #registrations = new Map<string, Registration>();
  readonly #tokens = new Map<EvmAddress, PrivateToken>();
  readonly #amounts = new Map<string, Map<EvmAddress, bigint>>();

  issueApiKey(): string {
    const apiKey = randomBytes(32).toString('hex');
    this.#apiKeys.add(apiKey);
    return apiKey;
  }

  hasApiKey(apiKey: string): boolean {
    return this.#apiKeys.has(apiKey);
  }

  /** Returns true when the registration is new. */
  register(registration: Registration): boolean {
    if (!this.#apiKeys.has(registration.apiKey)) {
      throw new UnknownApiKeyError('unknown api key');
    }
    const { apiKey, kind, contractAddress, viewingKey, evmAddress } = registration;
    const key = `${apiKey}|${accountKey(kind, contractAddress, viewingKey)}|${evmAddress}`;
    if (this.#registrations.has(key)) {
      return false;
    }
    this.#registrations.set(key, registration);
    return true;
  }

  /**
   * Replaces what the account (kind, contract, viewing key) holds. A CFT holds one token; a Passport one per token type.
   * The whole kind, version included, names the account: a registration of another version does not see these amounts.
   */
  setAmounts(kind: Kind, contractAddress: Hex32, viewingKey: string, posted: PostedAmount[]): PrivateToken[] {
    const { family } = kindParts(kind);
    if (family === 'cft' && (posted.length !== 1 || posted[0].tokenType !== null)) {
      throw new InputError('a cft account holds exactly one amount, without a token type');
    }
    if (family === 'passport' && posted.some((entry) => entry.tokenType === null)) {
      throw new InputError('every passport amount needs a token type');
    }
    const amounts = new Map<EvmAddress, bigint>();
    const tokens: PrivateToken[] = [];
    for (const { tokenType, amount, name, symbol, decimals } of posted) {
      const address = tokenAddress(contractAddress, tokenType);
      if (amounts.has(address)) {
        throw new InputError('a token type appears twice');
      }
      amounts.set(address, amount);
      tokens.push({ address, kind, contractAddress, tokenType, name, symbol, decimals });
    }
    for (const token of tokens) {
      this.#tokens.set(token.address, token);
    }
    this.#amounts.set(accountKey(kind, contractAddress, viewingKey), amounts);
    return tokens;
  }

  token(address: EvmAddress): PrivateToken | undefined {
    return this.#tokens.get(address);
  }

  /** The amount of `token` held through every registration of `holder` under `apiKey`; zero for anyone else. */
  balanceOf(apiKey: string, token: EvmAddress, holder: EvmAddress): bigint {
    let total = 0n;
    for (const registration of this.#matching(apiKey, holder)) {
      total += this.#amountsOf(registration).get(token) ?? 0n;
    }
    return total;
  }

  /** One entry per (token, holder) under `apiKey`, optionally for one holder. */
  privateTokens(apiKey: string, holder?: EvmAddress): Array<PrivateToken & { evmAddress: EvmAddress }> {
    const listed = new Map<string, PrivateToken & { evmAddress: EvmAddress }>();
    for (const registration of this.#matching(apiKey, holder)) {
      for (const address of this.#amountsOf(registration).keys()) {
        const token = this.#tokens.get(address);
        if (token) {
          listed.set(`${address}|${registration.evmAddress}`, { ...token, evmAddress: registration.evmAddress });
        }
      }
    }
    return [...listed.values()];
  }

  *#matching(apiKey: string, holder?: EvmAddress): Iterable<Registration> {
    for (const registration of this.#registrations.values()) {
      if (registration.apiKey === apiKey && (holder === undefined || registration.evmAddress === holder)) {
        yield registration;
      }
    }
  }

  #amountsOf({ kind, contractAddress, viewingKey }: Registration): Map<EvmAddress, bigint> {
    return this.#amounts.get(accountKey(kind, contractAddress, viewingKey)) ?? new Map();
  }
}
