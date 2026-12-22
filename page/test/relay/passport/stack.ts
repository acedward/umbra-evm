// The Passport drivers' client stack: midnight-js 5.0.1 providers (ledger-v9 1.0.2, compact-runtime 0.21.0) for a
// Passport tree built with passport-port/ (Compact 0.36.1), the contract-state read, and the proof gate on host load.

import { loadavg } from 'node:os';

import { ContractState } from '@midnight-ntwrk/compact-runtime';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { createLedger9MidnightProvider, createLedger9WalletProvider } from '@midnight-ntwrk/midnight-js-types';
import { createMidnightProviders } from '@midnight-ntwrk/midnight-js-utils';
import * as ledger from '@midnightntwrk/ledger-v9';

import type { KeyedIndexer } from '../helpers/keyed-indexer.ts';

export const stack = 'midnight-js 5.0.1';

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

/** midnight-js providers for the account contract; with `client`, the wallet and the submission are the relay's. */
export async function passportProviders(o: StackOptions): Promise<any> {
  const zkConfigProvider = new NodeZkConfigProvider<string>(o.accountZk);
  const reads = {
    privateStateProvider: o.privateStateProvider,
    publicDataProvider: indexerPublicDataProvider({
      queryURL: o.indexer.httpUrl,
      subscriptionURL: o.indexer.wsUrl,
      webSocket: o.indexer.WebSocket as any,
    }),
    zkConfigProvider,
    config: { networkId: o.networkId, ttlSeconds: 3600 },
  };
  const c = o.client;
  if (!c) return reads;
  if (!o.userProofServer) throw new Error('a driver that sends transactions needs the user proof server');
  return createMidnightProviders({
    ...reads,
    proofProvider: httpClientProofProvider({ url: o.userProofServer, zkConfigProvider }),
    walletProvider: createLedger9WalletProvider({
      getCoinPublicKey: () => c.coinPublicKey,
      getEncryptionPublicKey: () => c.encryptionPublicKey,
      async balanceTx(tx: any, ttl?: Date) {
        return ledger.Transaction.deserialize('signature', 'proof', 'binding', await c.balance(tx.serialize(), ttl));
      },
    } as any),
    midnightProvider: createLedger9MidnightProvider(async (tx: any) => (await c.submit(tx.serialize())) as any),
  } as any);
}

/** The contract's state on chain (compact-runtime's `ContractState`: `data`, `maintenanceAuthority`, `operations()`). */
export async function contractState(providers: any, address: string): Promise<any | null> {
  const read: any = await providers.publicDataProvider.queryContractState(address);
  return read ? read.contractState.deserialize({ v9: ContractState }) : null;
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
