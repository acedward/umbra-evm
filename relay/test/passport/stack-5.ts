// The Passport drivers' providers and contract-state read on midnight-js 5.0.1 (ledger-v9 1.0.2, compact-runtime
// 0.21.0, a Compact 0.36.1 build). helpers/driver.ts (`passportBundle`) bundles this file as `@passport-stack` for a
// Passport tree on these versions; stack-rc.ts is the same surface on Passport's own pins.

import { ContractState } from '@midnight-ntwrk/compact-runtime';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { createLedger9MidnightProvider, createLedger9WalletProvider } from '@midnight-ntwrk/midnight-js-types';
import { createMidnightProviders } from '@midnight-ntwrk/midnight-js-utils';
import * as ledger from '@midnightntwrk/ledger-v9';

import type { StackOptions } from './stack.ts';

export const stack = 'midnight-js 5.0.1';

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
