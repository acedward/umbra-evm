// The Passport drivers' providers and contract-state read on Passport PR 188's own pins (midnight-js 5.0.0-rc.2,
// ledger-v9 1.0.0-rc.5, a Compact 0.35.0 build). helpers/driver.ts (`passportBundle`) bundles this file as
// `@passport-stack` for a Passport tree on these pins; stack-5.ts is the same surface on midnight-js 5.0.1.

import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { setNetworkId } from '@midnight-ntwrk/midnight-js-network-id';
import { NodeZkConfigProvider, nodeZkConfigRegistry } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { createMidnightProvider, createWalletProvider } from '@midnight-ntwrk/midnight-js-types';
import * as ledger from '@midnightntwrk/ledger-v9';

import { retryOnDrop, type StackOptions } from './stack.ts';

export const stack = 'midnight-js 5.0.0-rc.2';

/** midnight-js providers for the account contract; with `client`, the wallet and the submission are the relay's. */
export async function passportProviders(o: StackOptions): Promise<any> {
  setNetworkId(o.networkId as never);
  const pdp: any = indexerPublicDataProvider(o.indexer.httpUrl, o.indexer.wsUrl, o.indexer.WebSocket as never);
  pdp.watchForTxData = retryOnDrop(pdp.watchForTxData.bind(pdp));
  pdp.watchForDeployTxData = retryOnDrop(pdp.watchForDeployTxData.bind(pdp));
  const providers: any = {
    privateStateProvider: o.privateStateProvider,
    publicDataProvider: pdp,
    zkConfigProvider: new NodeZkConfigProvider(o.accountZk),
  };
  if (o.userProofServer) providers.proofProvider = httpClientProofProvider(o.userProofServer, await nodeZkConfigRegistry(o.managed));
  const c = o.client;
  if (c) {
    providers.walletProvider = createWalletProvider({
      getCoinPublicKey: () => c.coinPublicKey,
      getEncryptionPublicKey: () => c.encryptionPublicKey,
      async balanceTx(tx: any, ttl?: Date) {
        return ledger.Transaction.deserialize('signature', 'proof', 'binding', await c.balance(tx.serialize(), ttl)) as any;
      },
    } as any);
    providers.midnightProvider = createMidnightProvider(async (tx: any) => (await c.submit(tx.serialize())) as any);
  }
  return providers;
}

/** The contract's state on chain (compact-runtime's `ContractState`: `data`, `maintenanceAuthority`, `operations()`). */
export async function contractState(providers: any, address: string): Promise<any | null> {
  return (await providers.publicDataProvider.queryContractState(address)) ?? null;
}
