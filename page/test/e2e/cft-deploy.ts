// Deploys an UmbraCft token for the proving tests on a network that has no standard token (a local network): in Node,
// with the circuit files from the page's host, the user's proof server and the relay, as the page builds its own
// transactions. The page itself deploys no token. The metadata authority is a fresh key of this run; no metadata is
// published (the page reads the name, symbol and decimals from the ledger).

import { getRandomValues } from 'node:crypto';

import { CompiledContract } from '@midnight-ntwrk/compact-js';
import { deployContract } from '@midnight-ntwrk/midnight-js-contracts';
import { FetchZkConfigProvider } from '@midnight-ntwrk/midnight-js-fetch-zk-config-provider';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { createLedger9MidnightProvider, createLedger9WalletProvider, type PrivateStateProvider } from '@midnight-ntwrk/midnight-js-types';
import { createMidnightProviders } from '@midnight-ntwrk/midnight-js-utils';
import * as ledger from '@midnightntwrk/ledger-v9';
import * as CftModule from 'cft-managed/contract/index.js';

import { accountIdOf } from '../../src/cft/keys.ts';
import { relayClient } from '../../src/relay-provider.ts';
import { hexToBytes } from '../../vendor/passport/src/wallet/hex.js';

export interface DeployTarget {
  /** The page's host: circuit files under /zk/cft/, the indexer under /indexer. */
  hostUrl: string;
  relayUrl: string;
  relayToken?: string;
  proofServer: string;
  networkId: string;
  /** `<UmbraCft build>/contract/managed`. */
  managedDir: string;
}

export interface DeployedToken {
  address: string;
  txId: string;
  txHash: string;
  metadataAuthority: string;
}

/** midnight-js's PrivateStateProvider in memory: the deployment stores an empty private state and its maintenance key. */
function memoryPrivateStateProvider(): PrivateStateProvider {
  const states = new Map<string, unknown>();
  const signingKeys = new Map<string, unknown>();
  return {
    forContract(contractAddress: string) {
      const key = (id: string) => `${String(contractAddress)}:${id}`;
      return {
        contractAddress: String(contractAddress),
        set: async (id: string, state: unknown) => void states.set(key(id), state),
        get: async (id: string) => states.get(key(id)) ?? null,
        remove: async (id: string) => void states.delete(key(id)),
        clear: async () => {
          for (const k of [...states.keys()]) if (k.startsWith(`${String(contractAddress)}:`)) states.delete(k);
        },
      };
    },
    clearAll: async () => states.clear(),
    setSigningKey: async (address: string, k: unknown) => void signingKeys.set(String(address), k),
    getSigningKey: async (address: string) => signingKeys.get(String(address)) ?? null,
    removeSigningKey: async (address: string) => void signingKeys.delete(String(address)),
    clearSigningKeys: async () => signingKeys.clear(),
  } as unknown as PrivateStateProvider;
}

export async function deployToken(t: DeployTarget, fields: { name: string; symbol: string; decimals: number }): Promise<DeployedToken> {
  const zk = new FetchZkConfigProvider<string>(`${t.hostUrl}/zk/cft`, { fetchFunc: (u: string, i?: RequestInit) => globalThis.fetch(u, i) } as never);
  const relay = relayClient({ url: t.relayUrl, token: t.relayToken, fetch: (u, i) => globalThis.fetch(u, i) });
  const keys = ledger.ZswapSecretKeys.fromSeed(getRandomValues(new Uint8Array(32)));
  const publicDataProvider = indexerPublicDataProvider({
    queryURL: `${t.hostUrl}/indexer`,
    subscriptionURL: `${t.hostUrl.replace(/^http/, 'ws')}/indexer/ws`,
    webSocket: WebSocket as never,
  });
  const providers = createMidnightProviders({
    privateStateProvider: memoryPrivateStateProvider(),
    publicDataProvider,
    zkConfigProvider: zk,
    proofProvider: httpClientProofProvider({ url: t.proofServer, zkConfigProvider: zk }),
    walletProvider: createLedger9WalletProvider({
      getCoinPublicKey: () => keys.coinPublicKey,
      getEncryptionPublicKey: () => keys.encryptionPublicKey,
      async balanceTx(tx: { serialize(): Uint8Array }, ttl?: Date) {
        const answer = await relay.balance(tx.serialize(), ttl);
        return ledger.Transaction.deserialize('signature', 'proof', 'binding', answer.tx);
      },
    } as never),
    midnightProvider: createLedger9MidnightProvider(async (tx: { serialize(): Uint8Array }) => (await relay.submit(tx.serialize())) as never),
    config: { networkId: t.networkId, ttlSeconds: 3600 },
  } as never);
  // The constructor reads no witness; the token's circuits are called by the page, with its own witnesses.
  const unused = (): never => {
    throw new Error('not used by the deployment');
  };
  const witnesses = Object.fromEntries(
    ['wit_ConfidentialTokenSK', 'wit_ConfidentialTokenEK', 'wit_PlaintextBalance', 'wit_RandomnessSeed', 'wit_MetadataAuthoritySK'].map((w) => [w, unused]),
  );
  const compiled = CompiledContract.make('UmbraCft', CftModule.Contract).pipe(
    CompiledContract.withWitnesses(witnesses as never),
    CompiledContract.withCompiledFileAssets(t.managedDir),
  );
  const authority = accountIdOf(getRandomValues(new Uint8Array(32)));
  try {
    const deployed = (await deployContract(providers, {
      compiledContract: compiled,
      args: [fields.name, fields.symbol, BigInt(fields.decimals), hexToBytes(authority)],
      privateStateId: 'umbra-cft',
      initialPrivateState: {},
    } as never)) as { deployTxData: { public: { contractAddress: string; txId: string; txHash: string } } };
    const pub = deployed.deployTxData.public;
    return { address: String(pub.contractAddress), txId: String(pub.txId), txHash: String(pub.txHash), metadataAuthority: authority };
  } finally {
    await (publicDataProvider as unknown as { dispose?: () => Promise<void> }).dispose?.();
  }
}
