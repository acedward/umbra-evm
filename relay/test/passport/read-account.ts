// Reads a deployed Passport account with its device's software key, and sends nothing.
//
// In a process that knows only the account's address and the key: CustodyAccount.connect (midnight-js's
// findDeployedContract, which compares every local verifier key with the one on chain), then restoreEvmK256Device
// derives the device's blind again from the key (the two privacy-key signatures) and keeps it only if the account
// holds a live entry for it, and resolveEvmK256Counter finds that entry's use counter. Also reports the account's
// device count and maintenance authority.
//
// Bundled like deploy-account.ts. Arguments: JSON `{ indexerHttp, indexerWs, passportDir, networkId, evmKeyFile,
// address }`; an indexer that needs a key gets it from INDEXER_PROJECT_ID. Prints one line `RESULT {json}`.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { CompiledContract } from '@midnight-ntwrk/compact-js';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { setNetworkId } from '@midnight-ntwrk/midnight-js-network-id';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';

import { CustodyAccount } from '@passport/src/wallet/account.ts';
import { Contract } from '@passport/src/wallet/contract.ts';
import {
  SoftwareEvmWallet,
  evmK256DeviceFinds,
  resolveEvmK256Counter,
  restoreEvmK256Device,
} from '@passport/src/wallet/signer-evm-k256.ts';
import { makeWitnesses } from '@passport/src/wallet/witnesses.ts';

import { keyedIndexer } from '../helpers/keyed-indexer.ts';
import { memoryPrivateStateProvider } from '../helpers/memory-private-state.ts';

const cjsRequire = createRequire(import.meta.url);
const http = cjsRequire('node:http') as typeof import('node:http');
http.globalAgent = new http.Agent({ keepAlive: false });

const args = JSON.parse(process.argv[2]!) as {
  indexerHttp: string;
  indexerWs: string;
  passportDir: string;
  networkId: string;
  evmKeyFile: string;
  address: string;
};
setNetworkId(args.networkId as never);
const indexer = keyedIndexer(args.indexerHttp, args.indexerWs);
(globalThis as { WebSocket?: unknown }).WebSocket = indexer.WebSocket;

const accountZk = `${args.passportDir}/contract/contracts/managed/account`;
const pdp: any = indexerPublicDataProvider(indexer.httpUrl, indexer.wsUrl, indexer.WebSocket as never);
const providers: any = {
  privateStateProvider: memoryPrivateStateProvider(),
  publicDataProvider: pdp,
  zkConfigProvider: new NodeZkConfigProvider(accountZk),
};
const compiledContract = CompiledContract.make('account', Contract).pipe(
  CompiledContract.withWitnesses(makeWitnesses()),
  CompiledContract.withCompiledFileAssets(accountZk),
);

const hex = readFileSync(args.evmKeyFile, 'utf8').trim();
if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('the key file does not hold 32 bytes of lower-case hex');
const wallet = new SoftwareEvmWallet(BigInt(`0x${hex}`));

const t0 = Date.now();
const account = await CustodyAccount.connect(providers, compiledContract, args.address);
const connectMs = Date.now() - t0;
const restored = await restoreEvmK256Device({ wallet, network: args.networkId, accountIndex: 0, finds: evmK256DeviceFinds(account) });
if (restored.ok !== true) {
  process.stdout.write(`RESULT ${JSON.stringify({ address: args.address, connectMs, restored: restored, indexerRequests: indexer.counts })}\n`);
  process.exit(0);
}
const device = restored.value;
const counter = await resolveEvmK256Counter(account, device);
const l: any = await account.ledgerState();
const state: any = await pdp.queryContractState(args.address);
const authority = state.maintenanceAuthority;

const result = {
  address: args.address,
  networkId: args.networkId,
  connectMs,
  totalMs: Date.now() - t0,
  restored: { ok: true, source: restored.source },
  evmAddress: device.checksumAddress,
  useCounter: String(counter),
  ledger: {
    deviceCount: String(l.device_count),
    booted: Boolean(l.booted),
    authNonce: String(l.auth_nonce),
    deviceEpoch: String(l.device_epoch),
  },
  authority: {
    committee: authority.committee.length,
    threshold: Number(authority.threshold),
    counter: String(authority.counter),
  },
  operations: state.operations().length,
  indexerRequests: indexer.counts,
};
process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
process.exit(0);
