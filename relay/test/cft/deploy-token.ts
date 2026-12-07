// Does a transaction built and proved with cft-client's stack (midnight-js 5.0.1, ledger-v9 1.0.2, Compact 0.36.1) pass
// through the relay, which runs Passport's (wallet-sdk-facade 5.0.0-rc.0, ledger-v9 1.0.0-rc.5)? A CftToken is deployed
// and the deployer registers with it; the client has no wallet, so the relay balances and submits both (POST /balance
// with 1.0.2's unbound bytes, the relay's finalized bytes read back by 1.0.2, POST /submit). The register circuit is
// proved by the user's proof server given in the arguments (the stock 9.0.2, cft-client's own).
//
// Bundled by test/cft-token.test.ts and test/preprod/contract-calls.ts with esbuild (`--alias:@cft=<cft-client>`,
// packages external) into a directory whose node_modules is cft-client's own, so the driver and cft-client's code share
// one copy of every package. Prints one line `RESULT {json}`.
//
// `networkId` (default `undeployed`) names the network for midnight-js. The relay's token is `token` or the
// environment's RELAY_BEARER_TOKEN; an indexer that needs a key gets it from INDEXER_PROJECT_ID (see
// helpers/keyed-indexer.ts).

import { getRandomValues } from 'node:crypto';
import * as path from 'node:path';

import { CompiledContract } from '@midnight-ntwrk/compact-js';
import { deployContract } from '@midnight-ntwrk/midnight-js-contracts';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { levelPrivateStateProvider } from '@midnight-ntwrk/midnight-js-level-private-state-provider';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { createLedger9MidnightProvider, createLedger9WalletProvider } from '@midnight-ntwrk/midnight-js-types';
import { createMidnightProviders } from '@midnight-ntwrk/midnight-js-utils';
import * as ledger from '@midnightntwrk/ledger-v9';

import { Contract } from '@cft/contract/managed/contract/index.js';
import { accountIdOf, Plaintexts, scalarOf, witnesses } from '@cft/src/token.ts';

import { relayClient } from '../../../page/src/relay-provider.ts';
import { keyedIndexer } from '../helpers/keyed-indexer.ts';

const args = JSON.parse(process.argv[2]!) as {
  relayUrl: string;
  token?: string;
  indexerHttp: string;
  indexerWs: string;
  userProofServer: string;
  cftClientDir: string;
  workDir: string;
  networkId?: string;
};
const networkId = args.networkId ?? 'undeployed';
const indexer = keyedIndexer(args.indexerHttp, args.indexerWs);
(globalThis as { WebSocket?: unknown }).WebSocket = indexer.WebSocket;
const managed = path.join(args.cftClientDir, 'contract', 'managed');

interface TxRecord {
  index: number;
  unboundBytes: number;
  balanceMs: number;
  ttlLeftAfterBalanceMs: number;
  finalizedBytes: number;
  submitMs: number;
  txId: string;
  txHash: string;
}

const client = relayClient({ url: args.relayUrl, token: args.token ?? process.env.RELAY_BEARER_TOKEN });
const records: TxRecord[] = [];
let pending: Omit<TxRecord, 'submitMs' | 'txId'> | undefined;

const walletKeys = ledger.ZswapSecretKeys.fromSeed(getRandomValues(new Uint8Array(32)));
const secrets = {
  secretKey: getRandomValues(new Uint8Array(32)),
  encryptionKey: getRandomValues(new Uint8Array(32)),
  storagePassword: `Cft#${Buffer.from(getRandomValues(new Uint8Array(24))).toString('base64url')}`,
};
const plaintexts = new Plaintexts(scalarOf(secrets));
const me = accountIdOf(secrets.secretKey);

const zkConfigProvider = new NodeZkConfigProvider<string>(managed);
const providers: any = createMidnightProviders({
  privateStateProvider: levelPrivateStateProvider({
    midnightDbName: path.join(args.workDir, 'cft-private-state'),
    privateStateStoreName: 'cft-private-state',
    signingKeyStoreName: 'cft-signing-keys',
    privateStoragePasswordProvider: () => secrets.storagePassword,
    accountId: walletKeys.coinPublicKey,
  }),
  publicDataProvider: indexerPublicDataProvider({
    queryURL: indexer.httpUrl,
    subscriptionURL: indexer.wsUrl,
    webSocket: indexer.WebSocket as any,
  }),
  zkConfigProvider,
  proofProvider: httpClientProofProvider({ url: args.userProofServer, zkConfigProvider }),
  walletProvider: createLedger9WalletProvider({
    getCoinPublicKey: () => walletKeys.coinPublicKey,
    getEncryptionPublicKey: () => walletKeys.encryptionPublicKey,
    async balanceTx(tx, ttl) {
      const bytes = tx.serialize();
      const started = Date.now();
      const answer = await client.balance(bytes, ttl);
      pending = {
        index: records.length + 1,
        unboundBytes: bytes.length,
        balanceMs: Date.now() - started,
        ttlLeftAfterBalanceMs: answer.ttl.getTime() - Date.now(),
        finalizedBytes: answer.tx.length,
        txHash: answer.txHash,
      };
      // The relay's finalized bytes (ledger-v9 rc.5), read back by this client's 1.0.2.
      return ledger.Transaction.deserialize('signature', 'proof', 'binding', answer.tx);
    },
  } as any),
  midnightProvider: createLedger9MidnightProvider(async (tx) => {
    const started = Date.now();
    const txId = await client.submit(tx.serialize());
    records.push({ ...(pending as NonNullable<typeof pending>), submitMs: Date.now() - started, txId });
    pending = undefined;
    return txId as any;
  }),
  config: { networkId, ttlSeconds: 3600 },
} as any);

const compiledContract = CompiledContract.make('CftToken', Contract).pipe(
  CompiledContract.withWitnesses(witnesses(secrets as any, plaintexts) as any),
  CompiledContract.withCompiledFileAssets(managed),
);

const t0 = Date.now();
const deployed: any = await deployContract(providers, {
  compiledContract,
  args: ['Relay test', 'PRT', 0n, Uint8Array.from(Buffer.from(me, 'hex'))],
  privateStateId: 'cft-client',
  initialPrivateState: {},
} as any);
const deployMs = Date.now() - t0;
// The register call is recorded whatever the node answers: on a node whose contract runtime is older than the
// client's, the node can refuse it after the relay has balanced it (see test/cft-token.test.ts).
const t1 = Date.now();
let register: Record<string, unknown>;
try {
  const registered: any = await deployed.callTx.register();
  register = { ms: Date.now() - t1, txId: String(registered.public.txId), status: String(registered.public.status) };
} catch (e) {
  const cause = (e as { cause?: unknown }).cause;
  register = { ms: Date.now() - t1, refused: String(e).slice(0, 300), cause: String(cause ?? '').slice(0, 300), balanced: pending ?? null };
}

const result = {
  address: String(deployed.deployTxData.public.contractAddress),
  account: me,
  networkId,
  userProofServer: args.userProofServer,
  indexerRequests: indexer.counts,
  deploy: { ms: deployMs, txId: String(deployed.deployTxData.public.txId), status: String(deployed.deployTxData.public.status) },
  register,
  transactions: records,
};
process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
process.exit(0);
