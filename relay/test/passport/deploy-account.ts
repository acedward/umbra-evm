// One Passport account, PR 188 as it is, deployed through the relay, on the localnet or on Preprod.
//
// PR 188 has no evm_k256 deploy path, so: CustodyAccount.deployDormant with an EvmK256Device of a
// SoftwareEvmWallet, then callTx.activate_initial_device_with_evm_k256(...device.activationArgs(salt)). 14 deploy
// transactions (1 ContractDeploy, 13 MaintenanceUpdate, the last retiring the authority) and the activation: 15.
// The client has no wallet: every transaction is balanced and submitted by the relay (page/src/relay-provider.ts);
// the activation's circuit is proved by the "user's" proof server given on the command line.
//
// Bundled with esbuild by helpers/driver.ts (`passportBundle`: `@passport` is <passport>/contract, `@passport-stack` the
// stack file for the tree's midnight-js version, packages external) into a directory whose node_modules is Passport's
// own, so this driver, Passport's client and its compiled contract share one copy of every package. Prints one line
// `RESULT {json}`; a run that stops part way prints `PARTIAL {json}` (the transactions accepted so far, the step it
// stopped in and the error) and exits 1.
//
// `networkId` (default `undeployed`) names the network for midnight-js and for the device's blind. With `evmKeyFile`,
// the software key is read from that file (32 bytes, hex), or generated and written there (mode 600) when the file
// does not exist. The relay's token is `token` or the environment's RELAY_BEARER_TOKEN; an indexer that needs a key
// gets it from INDEXER_PROJECT_ID (see helpers/keyed-indexer.ts). With `maxLoad`, each proof waits until the host's
// five-minute load average is below it (stack.ts `gateProofsOnLoad`); the waits are reported as `loadWaits`.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { CompiledContract } from '@midnight-ntwrk/compact-js';
import * as ledger from '@midnightntwrk/ledger-v9';

import { CustodyAccount } from '@passport/src/wallet/account.ts';
import { Contract, ledger as accountLedger } from '@passport/src/wallet/contract.ts';
import { generateEncKeyPair } from '@passport/src/wallet/inbox.ts';
import { EvmK256Device, SoftwareEvmWallet } from '@passport/src/wallet/signer-evm-k256.ts';
import { makeWitnesses } from '@passport/src/wallet/witnesses.ts';
import { contractState, passportProviders, stack } from '@passport-stack';

import { relayClient } from '../../../page/src/relay-provider.ts';
import { keyedIndexer } from '../helpers/keyed-indexer.ts';
import { memoryPrivateStateProvider } from '../helpers/memory-private-state.ts';
import { gateProofsOnLoad } from './stack.ts';

// As Passport's src/node/wallet.ts: fresh sockets per indexer request, and `ws` for GraphQL subscriptions.
const cjsRequire = createRequire(import.meta.url);
const http = cjsRequire('node:http') as typeof import('node:http');
http.globalAgent = new http.Agent({ keepAlive: false });

const args = JSON.parse(process.argv[2]!) as {
  relayUrl: string;
  token?: string;
  indexerHttp: string;
  indexerWs: string;
  userProofServer: string;
  passportDir: string;
  networkId?: string;
  evmKeyFile?: string;
  /** If set, each proof waits until the host's five-minute load average is below it. */
  maxLoad?: number;
};
const networkId = args.networkId ?? 'undeployed';
const indexer = keyedIndexer(args.indexerHttp, args.indexerWs);
(globalThis as { WebSocket?: unknown }).WebSocket = indexer.WebSocket;

const managed = `${args.passportDir}/contract/contracts/managed`;
const accountZk = `${managed}/account`;

interface TxRecord {
  index: number;
  balanceStartedAt: string;
  balanceMs: number;
  ttlLeftAfterBalanceMs: number;
  submitMs: number;
  txId: string;
  txHash: string;
}

const relay = { url: args.relayUrl, token: args.token ?? (process.env.RELAY_BEARER_TOKEN?.trim() || undefined) };
const client = relayClient(relay);
const records: TxRecord[] = [];
/** Submissions the relay answered with an error (Passport's wave deploy retries some of them). */
const refusals: { index: number; txHash: string | undefined; at: string; error: string }[] = [];
let pending: Omit<TxRecord, 'submitMs' | 'txId'> | undefined;

const seed = new Uint8Array(32);
globalThis.crypto.getRandomValues(seed);
const clientKeys = ledger.ZswapSecretKeys.fromSeed(seed);

const providers: any = await passportProviders({
  networkId,
  indexer,
  managed,
  accountZk,
  privateStateProvider: memoryPrivateStateProvider(),
  userProofServer: args.userProofServer,
  client: {
    coinPublicKey: clientKeys.coinPublicKey,
    encryptionPublicKey: clientKeys.encryptionPublicKey,
    async balance(bytes, ttl) {
      const started = Date.now();
      const answer = await client.balance(bytes, ttl);
      pending = {
        index: records.length + 1,
        balanceStartedAt: new Date(started).toISOString(),
        balanceMs: Date.now() - started,
        ttlLeftAfterBalanceMs: answer.ttl.getTime() - Date.now(),
        txHash: answer.txHash,
      };
      return answer.tx;
    },
    async submit(bytes) {
      const started = Date.now();
      let txId: string;
      try {
        txId = await client.submit(bytes);
      } catch (e) {
        refusals.push({ index: records.length + 1, txHash: pending?.txHash, at: new Date().toISOString(), error: e instanceof Error ? e.message : String(e) });
        throw e;
      }
      records.push({ ...(pending as NonNullable<typeof pending>), submitMs: Date.now() - started, txId });
      pending = undefined;
      return txId;
    },
  },
});

const loadWaits =
  args.maxLoad === undefined ? null : gateProofsOnLoad(providers, args.maxLoad, (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`));

const compiledContract = CompiledContract.make('account', Contract).pipe(
  CompiledContract.withWitnesses(makeWitnesses()),
  CompiledContract.withCompiledFileAssets(accountZk),
);

/** The software key: from `evmKeyFile` when it exists, else fresh (and saved there, mode 600, when a path is given). */
function evmKey(): SoftwareEvmWallet {
  if (args.evmKeyFile && existsSync(args.evmKeyFile)) {
    const hex = readFileSync(args.evmKeyFile, 'utf8').trim();
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('the key file does not hold 32 bytes of lower-case hex');
    return new SoftwareEvmWallet(BigInt(`0x${hex}`));
  }
  const w = SoftwareEvmWallet.generate();
  if (args.evmKeyFile) writeFileSync(args.evmKeyFile, `${w.sk.toString(16).padStart(64, '0')}\n`, { mode: 0o600, flag: 'wx' });
  return w;
}

const evmWallet = evmKey();
const device = await EvmK256Device.enrol(evmWallet, networkId, 0);
const encKeys = generateEncKeyPair();

let step = 'deploy';
const t0 = Date.now();
let deployMs: number;
let activationMs: number;
let dormant: Awaited<ReturnType<typeof CustodyAccount.deployDormant>>;
let account: any;
let activation: any;
try {
  dormant = await CustodyAccount.deployDormant(providers, compiledContract, device as any, encKeys);
  deployMs = Date.now() - t0;
  account = dormant.finish() as any;
  step = 'activation';
  const t1 = Date.now();
  activation = await account.handle.callTx.activate_initial_device_with_evm_k256(...device.activationArgs(dormant.salt));
  activationMs = Date.now() - t1;
} catch (e) {
  // The error as an uncaught one would print it, then the record of what was done.
  process.stderr.write(`${e instanceof Error ? (e.stack ?? `${e.name}: ${e.message}`) : String(e)}\n`);
  const partial = {
    networkId,
    evmAddress: device.checksumAddress,
    step,
    address: step === 'activation' ? dormant!.address : null,
    error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
    elapsedMs: Date.now() - t0,
    transactions: records,
    refusals,
    loadWaits,
    unsubmitted: pending ?? null,
    indexerRequests: indexer.counts,
  };
  process.stdout.write(`PARTIAL ${JSON.stringify(partial)}\n`);
  process.exit(1);
}

const state: any = await contractState(providers, dormant.address);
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
  networkId,
  stack,
  address: dormant.address,
  evmAddress: device.checksumAddress,
  userProofServer: args.userProofServer,
  deployMs,
  activationMs,
  totalMs: Date.now() - t0,
  activationTxId: activation?.public?.txId ?? null,
  activationStatus: String(activation?.public?.status ?? ''),
  transactions: records,
  refusals,
  loadWaits,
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
  indexerRequests: indexer.counts,
};
process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
process.exit(0);
