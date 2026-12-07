// A client of the relay with no wallet (midnight-js 5.0.1, ledger-v9 1.0.2): it builds and proves transactions of the
// counter contract (Compact 0.36.1) with the user's proof server and leaves balancing and submission to the relay
// through page/src/relay-provider.ts.

import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';

import { CompiledContract } from '@midnight-ntwrk/compact-js';
import { ContractState } from '@midnight-ntwrk/compact-runtime';
import {
  createUnprovenCallTx,
  createUnprovenDeployTx,
  deployContract,
} from '@midnight-ntwrk/midnight-js-contracts';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import {
  createLedger9MidnightProvider,
  createLedger9WalletProvider,
  type SerializedContractState,
} from '@midnight-ntwrk/midnight-js-types';
import { createMidnightProviders } from '@midnight-ntwrk/midnight-js-utils';
import * as ledger from '@midnightntwrk/ledger-v9';

import { relaySubmitter, relayWalletProvider, type RelayOptions } from '../../../page/src/relay-provider.ts';
import type { TestEnv } from './env.ts';
import { memoryPrivateStateProvider } from './memory-private-state.ts';

(globalThis as { WebSocket?: unknown }).WebSocket = WebSocket;

/** A client key pair the relay never sees the secret of (the page derives its own). */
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

function publicData(env: TestEnv) {
  return indexerPublicDataProvider({ queryURL: env.indexerHttp, subscriptionURL: env.indexerWs, webSocket: WebSocket as any });
}

/** midnight-js providers whose wallet and submission are the relay's; `submitted` records every id the relay returns. */
export async function counterProviders(env: TestEnv, relay: RelayOptions, proofServer = env.userProofServer, networkId = 'undeployed') {
  const { dir } = await counterModule(env);
  const keys = clientKeys();
  const submitted: string[] = [];
  const submit = relaySubmitter(relay);
  const zkConfigProvider = new NodeZkConfigProvider<string>(dir);
  return {
    submitted,
    keys,
    providers: createMidnightProviders({
      privateStateProvider: memoryPrivateStateProvider(),
      publicDataProvider: publicData(env),
      zkConfigProvider,
      proofProvider: httpClientProofProvider({ url: proofServer, zkConfigProvider }),
      walletProvider: createLedger9WalletProvider(
        relayWalletProvider({
          ...relay,
          ...keys,
          deserializeFinalized: (b: Uint8Array) => ledger.Transaction.deserialize('signature', 'proof', 'binding', b),
        }),
      ),
      midnightProvider: createLedger9MidnightProvider(async (tx) => {
        const id = await submit(tx);
        submitted.push(id);
        return id;
      }),
      config: { networkId, ttlSeconds: 3600 },
    } as any) as any,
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
  const proved = await providers.proofProvider.proveTx(unproven.private.unprovenTx);
  return { bytes: proved.serialize() as Uint8Array, proveMs: Date.now() - t0 };
}

/** A proved, unbound counter deploy, built and proved by the client alone (no wallet), and the address it deploys to. */
export async function provedDeploy(env: TestEnv, relay: RelayOptions) {
  const { compiled } = await counterModule(env);
  const { providers } = await counterProviders(env, relay);
  const data: any = await createUnprovenDeployTx(providers, { compiledContract: compiled } as any);
  const proved = await providers.proofProvider.proveTx(data.private.unprovenTx);
  return { bytes: proved.serialize() as Uint8Array, address: String(data.public.contractAddress) };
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
  const read = await publicData(env).queryContractState(address as any);
  if (!read) throw new Error(`no contract state at ${address}`);
  const serialized = read.contractState;
  if (serialized.era !== 'v9') throw new Error(`the contract state at ${address} is ${serialized.era}, not v9`);
  const state = (serialized as SerializedContractState<'v9'>).deserialize({ v9: ContractState });
  return BigInt(mod.ledger(state.data).round);
}
