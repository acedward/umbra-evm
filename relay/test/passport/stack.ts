// What the Passport drivers need from a client stack, whichever midnight-js version the Passport tree pins:
// stack-rc.ts (Passport PR 188's own pins) and stack-5.ts (midnight-js 5.0.1) implement it, and helpers/driver.ts
// bundles the one that matches the tree as `@passport-stack`.

import type { KeyedIndexer } from '../helpers/keyed-indexer.ts';

/** The client side of the relay: keys the relay never sees the secrets of, and the relay's two steps as bytes. */
export interface RelayClientSide {
  coinPublicKey: string;
  encryptionPublicKey: string;
  /** POST /balance: a proved, unbound transaction's bytes in, the finalized transaction's bytes out. */
  balance(bytes: Uint8Array, ttl?: Date): Promise<Uint8Array>;
  /** POST /submit: a finalized transaction's bytes in, its transaction id out. */
  submit(bytes: Uint8Array): Promise<string>;
}

export interface StackOptions {
  networkId: string;
  indexer: KeyedIndexer;
  /** `<passport>/contract/contracts/managed`. */
  managed: string;
  /** `<passport>/contract/contracts/managed/account`. */
  accountZk: string;
  privateStateProvider: unknown;
  /** The user's proof server; needed to send transactions. */
  userProofServer?: string;
  /** The relay; without it, the providers only read. */
  client?: RelayClientSide;
}

/** Retries a call whose HTTP response the indexer dropped part way ("Premature close"), as Passport's client does. */
export function retryOnDrop<A extends unknown[], R>(fn: (...a: A) => Promise<R>): (...a: A) => Promise<R> {
  return async (...a: A) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn(...a);
      } catch (e) {
        if (attempt > 3 || !/Premature close/.test(String(e))) throw e;
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    }
  };
}
