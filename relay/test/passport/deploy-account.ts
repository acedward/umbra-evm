// Plan P1.3 step 2 (and P1.5 step 1): one Passport account, PR 188 as it is, deployed through the relay.
//
// The P3 workaround (PR 188 has no evm_k256 deploy path): CustodyAccount.deployDormant with an EvmK256Device of a
// SoftwareEvmWallet, then callTx.activate_initial_device_with_evm_k256(...device.activationArgs(salt)). 14 deploy
// transactions (1 ContractDeploy, 13 MaintenanceUpdate, the last retiring the authority) and the activation: 15.
// The client has no wallet: every transaction is balanced and submitted by the relay (page/src/relay-provider.ts);
// the activation's circuit is proved by the "user's" proof server given on the command line.
//
// Bundled by test/passport-account.test.ts with esbuild (`--alias:@passport=<passport>/contract`, packages external)
// into a directory whose node_modules is Passport's own, so this driver, Passport's client and its compiled contract
// share one copy of every package. Prints one line `RESULT {json}`.

import { createRequire } from 'node:module';
import { WebSocket } from 'ws';

import { CompiledContract } from '@midnight-ntwrk/compact-js';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { setNetworkId } from '@midnight-ntwrk/midnight-js-network-id';
import { NodeZkConfigProvider, nodeZkConfigRegistry } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { createMidnightProvider, createWalletProvider } from '@midnight-ntwrk/midnight-js-types';
import * as ledger from '@midnightntwrk/ledger-v9';

import { CustodyAccount } from '@passport/src/wallet/account.ts';
import { Contract, ledger as accountLedger } from '@passport/src/wallet/contract.ts';
import { generateEncKeyPair } from '@passport/src/wallet/inbox.ts';
import { EvmK256Device, SoftwareEvmWallet } from '@passport/src/wallet/signer-evm-k256.ts';
import { makeWitnesses } from '@passport/src/wallet/witnesses.ts';

import { relayClient, relayWalletProvider } from '../../../page/src/relay-provider.ts';
import { memoryPrivateStateProvider } from '../helpers/memory-private-state.ts';

// As Passport's src/node/wallet.ts: fresh sockets per indexer request, and `ws` for GraphQL subscriptions.
const cjsRequire = createRequire(import.meta.url);
const http = cjsRequire('node:http') as typeof import('node:http');
http.globalAgent = new http.Agent({ keepAlive: false });
(globalThis as { WebSocket?: unknown }).WebSocket = WebSocket;

const args = JSON.parse(process.argv[2]!) as {
  relayUrl: string;
  token?: string;
  indexerHttp: string;
  indexerWs: string;
  userProofServer: string;
  passportDir: string;
};
setNetworkId('undeployed' as never);

const managed = `${args.passportDir}/contract/contracts/managed`;
const accountZk = `${managed}/account`;

function retryOnDrop<A extends unknown[], R>(fn: (...a: A) => Promise<R>): (...a: A) => Promise<R> {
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

interface TxRecord {
  index: number;
  balanceStartedAt: string;
  balanceMs: number;
  ttlLeftAfterBalanceMs: number;
  submitMs: number;
  txId: string;
  txHash: string;
}

const relay = { url: args.relayUrl, token: args.token };
const client = relayClient(relay);
const records: TxRecord[] = [];
let pending: Omit<TxRecord, 'submitMs' | 'txId'> | undefined;

const seed = new Uint8Array(32);
globalThis.crypto.getRandomValues(seed);
const clientKeys = ledger.ZswapSecretKeys.fromSeed(seed);
const baseWallet = relayWalletProvider({
  ...relay,
  coinPublicKey: clientKeys.coinPublicKey,
  encryptionPublicKey: clientKeys.encryptionPublicKey,
  deserializeFinalized: (b: Uint8Array) => ledger.Transaction.deserialize('signature', 'proof', 'binding', b),
});

const pdp: any = indexerPublicDataProvider(args.indexerHttp, args.indexerWs);
pdp.watchForTxData = retryOnDrop(pdp.watchForTxData.bind(pdp));
pdp.watchForDeployTxData = retryOnDrop(pdp.watchForDeployTxData.bind(pdp));

const providers: any = {
  privateStateProvider: memoryPrivateStateProvider(),
  publicDataProvider: pdp,
  zkConfigProvider: new NodeZkConfigProvider(accountZk),
  proofProvider: httpClientProofProvider(args.userProofServer, await nodeZkConfigRegistry(managed)),
  walletProvider: createWalletProvider({
    getCoinPublicKey: baseWallet.getCoinPublicKey,
    getEncryptionPublicKey: baseWallet.getEncryptionPublicKey,
    async balanceTx(tx: any, ttl?: Date) {
      const started = Date.now();
      const answer = await client.balance(tx.serialize(), ttl);
      pending = {
        index: records.length + 1,
        balanceStartedAt: new Date(started).toISOString(),
        balanceMs: Date.now() - started,
        ttlLeftAfterBalanceMs: answer.ttl.getTime() - Date.now(),
        txHash: answer.txHash,
      };
      return ledger.Transaction.deserialize('signature', 'proof', 'binding', answer.tx) as any;
    },
  } as any),
  midnightProvider: createMidnightProvider(async (tx: any) => {
    const started = Date.now();
    const txId = await client.submit(tx.serialize());
    records.push({ ...(pending as NonNullable<typeof pending>), submitMs: Date.now() - started, txId });
    pending = undefined;
    return txId as any;
  }),
};

const compiledContract = CompiledContract.make('account', Contract).pipe(
  CompiledContract.withWitnesses(makeWitnesses()),
  CompiledContract.withCompiledFileAssets(accountZk),
);

const evmWallet = SoftwareEvmWallet.generate();
const device = await EvmK256Device.enrol(evmWallet, 'undeployed', 0);
const encKeys = generateEncKeyPair();

const t0 = Date.now();
const dormant = await CustodyAccount.deployDormant(providers, compiledContract, device as any, encKeys);
const deployMs = Date.now() - t0;
const account = dormant.finish() as any;
const t1 = Date.now();
const activation: any = await account.handle.callTx.activate_initial_device_with_evm_k256(...device.activationArgs(dormant.salt));
const activationMs = Date.now() - t1;

const state: any = await pdp.queryContractState(dormant.address);
const l: any = accountLedger(state.data);
const authority = state.maintenanceAuthority;
const safe = <T>(f: () => T): T | string => {
  try {
    return f();
  } catch (e) {
    return `unreadable: ${String(e)}`;
  }
};

const result = {
  address: dormant.address,
  evmAddress: device.checksumAddress,
  userProofServer: args.userProofServer,
  deployMs,
  activationMs,
  totalMs: Date.now() - t0,
  activationTxId: activation?.public?.txId ?? null,
  activationStatus: String(activation?.public?.status ?? ''),
  transactions: records,
  onChain: {
    deviceCount: String(l.device_count),
    booted: Boolean(l.booted),
    authNonce: String(l.auth_nonce),
    authority: {
      committee: authority.committee.length,
      threshold: Number(authority.threshold),
      counter: String(authority.counter),
    },
    operations: safe(() => state.operations().length),
    deviceEntryAtCounter0: safe(() => Boolean(l.devices.member(device.entryAt(account.addressBytes, l.device_epoch, 0n)))),
  },
};
process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
process.exit(0);
