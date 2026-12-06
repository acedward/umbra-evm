// A client of the relay with no wallet, on Passport's pins (midnight-js 5.0.0-rc.2, ledger-v9 1.0.0-rc.5): it builds
// and proves transactions of the counter contract (Compact 0.35.0) with the user's proof server and leaves balancing
// and submission to the relay through page/src/relay-provider.ts.

import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';

import { CompiledContract } from '@midnight-ntwrk/compact-js';
import {
  createUnprovenCallTx,
  createUnprovenDeployTx,
  deployContract,
} from '@midnight-ntwrk/midnight-js-contracts';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { setNetworkId } from '@midnight-ntwrk/midnight-js-network-id';
import { NodeZkConfigProvider, nodeZkConfigRegistry } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { createMidnightProvider, createWalletProvider } from '@midnight-ntwrk/midnight-js-types';
import * as ledger from '@midnightntwrk/ledger-v9';

import { relaySubmitter, relayWalletProvider, type RelayOptions } from '../../../page/src/relay-provider.ts';
import type { TestEnv } from './env.ts';
import { memoryPrivateStateProvider } from './memory-private-state.ts';

(globalThis as { WebSocket?: unknown }).WebSocket = WebSocket;
setNetworkId('undeployed' as never);

/** A client key pair the relay never sees the secret of (the page derives its own, FR-006). */
export function clientKeys() {
  const seed = new Uint8Array(32);
  globalThis.crypto.getRandomValues(seed);
  const keys = ledger.ZswapSecretKeys.fromSeed(seed);
  return { coinPublicKey: keys.coinPublicKey, encryptionPublicKey: keys.encryptionPublicKey };
}

export async function counterModule(env: TestEnv) {
  const dir = path.join(env.fixturesDir, 'counter');
  const mod = await import(pathToFileURL(path.join(dir, 'contract', 'index.js')).href);
  const compiled = CompiledContract.make('counter', mod.Contract).pipe(
    CompiledContract.withVacantWitnesses,
    CompiledContract.withCompiledFileAssets(dir),
  );
  return { dir, mod, compiled };
}

/** midnight-js providers whose wallet and submission are the relay's; `submitted` records every id the relay returns. */
export async function counterProviders(env: TestEnv, relay: RelayOptions, proofServer = env.userProofServer) {
  const { dir } = await counterModule(env);
  const keys = clientKeys();
  const submitted: string[] = [];
  const submit = relaySubmitter(relay);
  return {
    submitted,
    keys,
    providers: {
      privateStateProvider: memoryPrivateStateProvider(),
      publicDataProvider: indexerPublicDataProvider(env.indexerHttp, env.indexerWs),
      zkConfigProvider: new NodeZkConfigProvider(dir),
      proofProvider: httpClientProofProvider(proofServer, await nodeZkConfigRegistry(env.fixturesDir)),
      walletProvider: createWalletProvider(
        relayWalletProvider({
          ...relay,
          ...keys,
          deserializeFinalized: (b: Uint8Array) => ledger.Transaction.deserialize('signature', 'proof', 'binding', b),
        }) as never,
      ),
      midnightProvider: createMidnightProvider(async (tx) => {
        const id = await submit(tx);
        submitted.push(id);
        return id as never;
      }),
    } as any,
  };
}

/** Deploys a counter through the relay's two-step path (balanceTx → POST /balance, submitTx → POST /submit). */
export async function deployCounter(env: TestEnv, relay: RelayOptions) {
  const { compiled } = await counterModule(env);
  const { providers, submitted } = await counterProviders(env, relay);
  const t0 = Date.now();
  const deployed: any = await deployContract(providers, { compiledContract: compiled } as any);
  return {
    address: String(deployed.deployTxData.public.contractAddress),
    txId: String(deployed.deployTxData.public.txId),
    status: String(deployed.deployTxData.public.status),
    ms: Date.now() - t0,
    submitted,
    deployed,
    providers,
  };
}

/** A proved, unbound `increment` call on `address`, built and proved by the client alone (no wallet). */
export async function provedIncrement(env: TestEnv, relay: RelayOptions, address: string, proofServer?: string) {
  const { compiled } = await counterModule(env);
  const { providers } = await counterProviders(env, relay, proofServer);
  const unproven: any = await createUnprovenCallTx(providers, {
    compiledContract: compiled,
    contractAddress: address,
    circuitId: 'increment',
  } as any);
  const t0 = Date.now();
  const proved: any = await providers.proofProvider.proveTx({ version: 'v9', tx: unproven.private.unprovenTx });
  return { bytes: proved.tx.serialize() as Uint8Array, proveMs: Date.now() - t0 };
}

/** The bytes of a valid but unproven transaction (a counter deploy before proving). */
export async function unprovenDeployBytes(env: TestEnv, relay: RelayOptions): Promise<Uint8Array> {
  const { compiled } = await counterModule(env);
  const { providers } = await counterProviders(env, relay);
  const data: any = await createUnprovenDeployTx(providers, { compiledContract: compiled } as any);
  return data.private.unprovenTx.serialize();
}

/** The counter's value on chain. */
export async function counterValue(env: TestEnv, address: string): Promise<bigint> {
  const { mod } = await counterModule(env);
  const pdp = indexerPublicDataProvider(env.indexerHttp, env.indexerWs);
  const state: any = await pdp.queryContractState(address);
  if (!state) throw new Error(`no contract state at ${address}`);
  return BigInt(mod.ledger(state.data).round);
}
