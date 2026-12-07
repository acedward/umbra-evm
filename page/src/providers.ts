// midnight-js providers for the page's two contracts in the browser, the Passport account and the UmbraCft token:
//
//   zk config      the page host's `/zk/account/` or `/zk/cft/` (circuit files of the builds the page was built with;
//                  each manifest's SHA-256 is pinned at build time, so files of another build are refused)
//   proofs         the user's proof server (a setting)
//   public data    the indexer through the page's host (same origin; the host adds the key)
//   wallet, submit the relay (`/balance`, `/submit`): it adds the DUST fee, signs, binds and submits
//   private state  IndexedDB, one database per MetaMask address (storage.ts)
//
// The page's own Zswap keys are fresh for each session: the page holds no coins of its own (the relay pays only the
// fee), so they only fill the wallet provider's two key fields.

import * as ledger from '@midnightntwrk/ledger-v9';
import { FetchZkConfigProvider } from '@midnight-ntwrk/midnight-js-fetch-zk-config-provider';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { createLedger9MidnightProvider, createLedger9WalletProvider, type PrivateStateProvider } from '@midnight-ntwrk/midnight-js-types';
import { createMidnightProviders } from '@midnight-ntwrk/midnight-js-utils';
import { CompiledContract } from '@midnight-ntwrk/compact-js';

import { Contract } from '../vendor/passport/src/wallet/contract.js';
import { makeWitnesses } from '../vendor/passport/src/wallet/witnesses.js';
import { indexerHttpUrl, indexerWsUrl } from './chain.ts';
import { logCall, logged } from './log.ts';
import { relayClient } from './relay-provider.ts';
import { relayToken, type Settings } from './settings.ts';

/** The two contracts whose circuit files the page's host serves. */
export type ZkKind = 'account' | 'cft';

/** The SHA-256 of the build's circuit manifest, pinned when the page was built. */
const manifestSha256 = (kind: ZkKind): string => (kind === 'cft' ? __CFT_MANIFEST_SHA256__ : __PASSPORT_MANIFEST_SHA256__);

export const zkBase = (kind: ZkKind): string => `${location.origin}/zk/${kind}`;

/** What the running operation is proving, for the log. */
let proving = 'transaction';
export function nowProving(label: string): void {
  proving = label;
}

/** Calls the page makes while one operation runs: the relay's answers and the proofs. */
export interface TxEvents {
  /** The relay balanced a transaction (its hash) and is about to be asked to submit it. */
  balanced?(txHash: string): void;
  /** The relay submitted a transaction: its id. */
  submitted?(txId: string): void;
  /** A proof request is about to be sent to the proof server. */
  proving?(label: string): void;
}

let events: TxEvents = {};
export function onTx(next: TxEvents): void {
  events = next;
}

/** The circuit files, fetched from the page's host and logged (prover keys are large). */
export function zkConfigProvider(kind: ZkKind): FetchZkConfigProvider<string> {
  return new FetchZkConfigProvider<string>(zkBase(kind), {
    expectedManifestHash: manifestSha256(kind),
    // cross-fetch's browser fetch must be called on the window, not as the provider's method.
    fetchFunc: ((url: string, init?: RequestInit) => {
      const path = new URL(String(url), location.href).pathname.replace(/^\/zk\/(?:account|cft)\//, '');
      if (!/^keys\/.*\.prover$/.test(path)) return globalThis.fetch(url, init);
      const entry = logCall('proof', `page host · GET ${path}`);
      return globalThis.fetch(url, init).then(
        (res) => {
          entry.done(`${res.status} · ${(Number(res.headers.get('content-length') ?? 0) / 2 ** 20).toFixed(0)} MiB`);
          return res;
        },
        (e: unknown) => {
          entry.fail(e instanceof Error ? e.message : String(e));
          throw e;
        },
      );
    }) as never,
  } as never);
}

export function compiledAccount() {
  return CompiledContract.make('account', Contract).pipe(
    CompiledContract.withWitnesses(makeWitnesses() as never),
    CompiledContract.withCompiledFileAssets(zkBase('account')),
  );
}

export interface PageProviders {
  providers: any;
  /** The page's session coin public key (hex), the wallet provider's. */
  coinPublicKey: string;
}

/** The providers for one contract: `kind` picks its circuit files. */
export function pageProviders(settings: Settings, privateStateProvider: PrivateStateProvider, kind: ZkKind = 'account'): PageProviders {
  const zk = zkConfigProvider(kind);
  const seed = new Uint8Array(32);
  globalThis.crypto.getRandomValues(seed);
  const keys = ledger.ZswapSecretKeys.fromSeed(seed);
  const relay = relayClient({ url: settings.relayUrl, token: relayToken(), fetch: (u, i) => globalThis.fetch(u, i) });
  const relayHost = settings.relayUrl ? new URL(settings.relayUrl).host : '(no relay set)';

  const proofs = httpClientProofProvider({ url: settings.proofServer, zkConfigProvider: zk });
  const proofProvider = {
    supportedEras: proofs.supportedEras,
    proveTx: (tx: unknown, config?: unknown) => {
      const label = proving;
      events.proving?.(label);
      return logged('proof', `POST ${new URL(settings.proofServer).host}/prove · ${label}`, { circuit: label, keyMaterial: 'prover key, verifier key, IR (from the page host)' },
        () => proofs.proveTx(tx as never, config as never), () => ['proved']);
    },
  };

  const providers = createMidnightProviders({
    privateStateProvider,
    publicDataProvider: indexerPublicDataProvider({ queryURL: indexerHttpUrl(), subscriptionURL: indexerWsUrl(), webSocket: WebSocket as never }),
    zkConfigProvider: zk,
    proofProvider,
    walletProvider: createLedger9WalletProvider({
      getCoinPublicKey: () => keys.coinPublicKey,
      getEncryptionPublicKey: () => keys.encryptionPublicKey,
      async balanceTx(tx: { serialize(): Uint8Array }, ttl?: Date) {
        const bytes = tx.serialize();
        const answer = await logged('relay', `POST ${relayHost}/balance`, { tx: `${bytes.length} bytes (proved, no fee)`, ttl },
          () => relay.balance(bytes, ttl), (a) => ['balanced', { txHash: a.txHash, estimatedFeeSpecks: a.estimatedFeeSpecks }]);
        events.balanced?.(answer.txHash);
        return ledger.Transaction.deserialize('signature', 'proof', 'binding', answer.tx);
      },
    } as never),
    midnightProvider: createLedger9MidnightProvider(async (tx: { serialize(): Uint8Array }) => {
      const bytes = tx.serialize();
      const txId = await logged('relay', `POST ${relayHost}/submit`, { tx: `${bytes.length} bytes (finalized)` },
        () => relay.submit(bytes), (id) => ['submitted', { txId: id }]);
      events.submitted?.(txId);
      return txId as never;
    }),
    config: { networkId: settings.networkId, ttlSeconds: 3600 },
  } as never);
  return { providers, coinPublicKey: keys.coinPublicKey };
}

/**
 * Whether the proof server answers at all, before anything is signed or built. A browser cannot read a reply from
 * another origin without CORS, but a `no-cors` request still fails when nothing listens.
 */
export async function proofServerAnswers(url: string): Promise<boolean> {
  const entry = logCall('proof', `GET ${new URL(url).host}/version`);
  try {
    await globalThis.fetch(`${url.replace(/\/+$/, '')}/version`, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    entry.done('answers');
    return true;
  } catch (e) {
    entry.fail(`no answer (${e instanceof Error ? e.message : String(e)})`);
    return false;
  }
}

/** The relay's status (its wallet's addresses and balances, never its keys). */
export async function relayStatus(settings: Settings): Promise<Record<string, unknown>> {
  if (!settings.relayUrl) throw new Error('Set the relay in Config first.');
  const relay = relayClient({ url: settings.relayUrl, token: relayToken(), fetch: (u, i) => globalThis.fetch(u, i) });
  return logged('relay', `GET ${new URL(settings.relayUrl).host}/status`, undefined, () => relay.status(), (s) => [
    s.synced === true ? 'synced' : 'not synced',
    { synced: s.synced, dust: (s.balances as { dust?: unknown } | undefined)?.dust },
  ]);
}
