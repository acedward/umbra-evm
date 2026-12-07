// What the Passport drivers need from a client stack, whichever midnight-js version the Passport tree pins:
// stack-rc.ts (Passport PR 188's own pins) and stack-5.ts (midnight-js 5.0.1) implement it, and helpers/driver.ts
// bundles the one that matches the tree as `@passport-stack`.

import { loadavg } from 'node:os';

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

export interface LoadWaits {
  /** The five-minute load average a proof waits to fall below. */
  maxLoad: number;
  /** Proofs that had to wait, and their total wait. */
  waits: number;
  waitedMs: number;
  /** The highest five-minute load average seen before a proof. */
  peakLoadBeforeProof: number;
}

/** Makes every `providers.proofProvider.proveTx` wait until the host's five-minute load average is below `maxLoad`, so
 *  that a run on a shared host pauses between transactions while the host stays loaded. The five-minute average
 *  passes over the short burst of a single proof and rises only with a load that lasts several minutes. */
export function gateProofsOnLoad(providers: { proofProvider?: object }, maxLoad: number, log: (line: string) => void): LoadWaits {
  const stats: LoadWaits = { maxLoad, waits: 0, waitedMs: 0, peakLoadBeforeProof: 0 };
  const inner = providers.proofProvider;
  if (!inner) return stats;
  providers.proofProvider = new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop !== 'proveTx' || typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        const started = Date.now();
        let load = loadavg()[1]!;
        stats.peakLoadBeforeProof = Math.max(stats.peakLoadBeforeProof, load);
        if (load >= maxLoad) {
          log(`load ${load.toFixed(2)} >= ${maxLoad}: waiting before the next proof`);
          while (load >= maxLoad) {
            await new Promise((r) => setTimeout(r, 5_000));
            load = loadavg()[1]!;
          }
          stats.waits++;
          stats.waitedMs += Date.now() - started;
          log(`load ${load.toFixed(2)}: proving after ${((Date.now() - started) / 1000).toFixed(0)} s`);
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return stats;
}
