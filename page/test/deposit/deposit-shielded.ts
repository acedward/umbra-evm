// Test only: a funded Midnight wallet deposits a shielded token into a Passport account itself, as a user's own wallet
// would. It builds the account's `deposit_shielded` call, proves it with a proof server, balances it with its own
// coins and DUST, and submits it to the node. The inbox entry is sealed to the account's X25519 public key (the page
// shows it under Receive), so the page finds the coin with that key. The relay plays no part.
//
//   node deposit-shielded.mjs balance
//   node deposit-shielded.mjs deposit <account address> <account encryption key> <token type> <amount>
//
// `balance` prints the wallet's shielded address and its balances. `deposit` checks the balance, deposits, and waits
// until the wallet has applied its own spend. Each prints one line `RESULT {json}`; a failure prints `FAILED {json}`
// and exits 1. Progress goes to stderr. Nothing secret is printed: the output passes through a filter that replaces
// the indexer key and the mnemonic's words.
//
// Settings (environment):
//   DEPOSIT_ENV_FILE        a KEY=value file holding the wallet's secret and the indexer key (read here only)
//   DEPOSIT_MNEMONIC_VAR    the secret's variable in that file (default PSS_MNEMONIC_A): a BIP-39 English mnemonic, or a
//                           32- or 64-byte hex seed (a local network's genesis wallet)
//   DEPOSIT_PROJECT_ID_VAR  the Blockfrost project id's variable (default PSS_BLOCKFROST_PROJECT_ID); an indexer that
//                           takes no key: set it to the empty string
//   DEPOSIT_NETWORK         the network id (default preprod)
//   DEPOSIT_INDEXER_HTTP    the indexer's GraphQL URL (default Blockfrost's Midnight Preprod indexer)
//   DEPOSIT_INDEXER_WS      its subscription URL (default: the GraphQL URL with ws(s) and `/ws`)
//   DEPOSIT_NODE_WS         the node (default ws://127.0.0.1:9944)
//   DEPOSIT_PROOF_SERVER    the proof server for the deposit's circuit and the wallet's spends (default http://127.0.0.1:6300)
//   DEPOSIT_STATE_FILE      the wallet's synced state: read at start when it exists, written (mode 600) once synced
//   DEPOSIT_START_STATE     a synced state to start from when DEPOSIT_STATE_FILE does not exist yet (only read), in the
//                           relay's `wallet-state.json` format; it must be of the same wallet and network
//   PASSPORT_ACCOUNT_ZK     <passport>/contract/contracts/managed/account
//
// Bundled by build.mjs against the Passport build's own packages (`@passport` is its `contract/`).

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

import { CompiledContract } from '@midnight-ntwrk/compact-js';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { createLedger9MidnightProvider, createLedger9WalletProvider } from '@midnight-ntwrk/midnight-js-types';
import { createMidnightProviders } from '@midnight-ntwrk/midnight-js-utils';
import * as ledger from '@midnightntwrk/ledger-v9';
import { NoOpTransactionHistoryStorage } from '@midnightntwrk/wallet-sdk-abstractions';
import { MidnightBech32m } from '@midnightntwrk/wallet-sdk-address-format';
import { DustWallet } from '@midnightntwrk/wallet-sdk-dust-wallet';
import { WalletFacade, type FacadeState } from '@midnightntwrk/wallet-sdk-facade';
import { HDWallet, Roles } from '@midnightntwrk/wallet-sdk-hd';
import { ShieldedWallet } from '@midnightntwrk/wallet-sdk-shielded';
import { createKeystore, PublicKey, UnshieldedWallet } from '@midnightntwrk/wallet-sdk-unshielded-wallet';
import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english.js';
import * as Rx from 'rxjs';
import { WebSocket as WsWebSocket } from 'ws';

import { CustodyAccount } from '@passport/src/wallet/account.ts';
import { Contract } from '@passport/src/wallet/contract.ts';
import { sealInboxEntry } from '@passport/src/wallet/inbox.ts';
import { makeWitnesses } from '@passport/src/wallet/witnesses.ts';

// ── Output that never carries a secret ─────────────────────────────────────

const secrets: string[] = [];
function redact(text: string): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join('<secret>');
  return out;
}
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
  stream.write = ((chunk: unknown, ...rest: unknown[]) =>
    write(typeof chunk === 'string' ? redact(chunk) : Buffer.isBuffer(chunk) ? redact(chunk.toString('utf8')) : chunk, ...rest)) as typeof stream.write;
}
const errorText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));
const progress = (line: string) => process.stderr.write(`${new Date().toISOString()} ${line}\n`);
function fail(e: unknown, extra: Record<string, unknown> = {}): never {
  process.stderr.write(`${e instanceof Error ? (e.stack ?? errorText(e)) : String(e)}\n`);
  process.stdout.write(`FAILED ${JSON.stringify({ error: errorText(e), indexerRequests: counts, ...extra })}\n`);
  process.exit(1);
}
process.on('uncaughtException', (e) => fail(e));
process.on('unhandledRejection', (e) => fail(e));

// ── Settings ───────────────────────────────────────────────────────────────

function envFile(path: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out.set(m[1]!, m[2]!.replace(/^(["'])(.*)\1$/, '$2'));
  }
  return out;
}

const env = (name: string, fallback?: string): string => {
  const v = process.env[name]?.trim();
  if (v) return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`set ${name}`);
};

const file = envFile(env('DEPOSIT_ENV_FILE'));
const mnemonic = file.get(env('DEPOSIT_MNEMONIC_VAR', 'PSS_MNEMONIC_A'))?.trim();
if (!mnemonic) throw new Error('the env file holds no secret under DEPOSIT_MNEMONIC_VAR');
secrets.push(mnemonic, ...mnemonic.split(/\s+/).filter((w) => w.length >= 3));
const projectIdVar = process.env.DEPOSIT_PROJECT_ID_VAR ?? 'PSS_BLOCKFROST_PROJECT_ID';
const projectId = projectIdVar === '' ? undefined : file.get(projectIdVar)?.trim();
if (projectIdVar !== '' && !projectId) throw new Error('the env file holds no project id under DEPOSIT_PROJECT_ID_VAR');
if (projectId) secrets.push(projectId);

const networkId = env('DEPOSIT_NETWORK', 'preprod');
const indexerHttp = env('DEPOSIT_INDEXER_HTTP', 'https://midnight-preprod.blockfrost.io/api/v0');
const indexerWs = env('DEPOSIT_INDEXER_WS', `${indexerHttp.replace(/^http/, 'ws').replace(/\/$/, '')}/ws`);
const nodeWs = env('DEPOSIT_NODE_WS', 'ws://127.0.0.1:9944');
const proofServer = env('DEPOSIT_PROOF_SERVER', 'http://127.0.0.1:6300');
const stateFile = env('DEPOSIT_STATE_FILE');
const accountZk = env('PASSPORT_ACCOUNT_ZK');

/** The URL with the project id as Blockfrost expects it (`?project_id=`); the key is never printed. */
function keyed(url: string): string {
  if (!projectId) return url;
  const u = new URL(url);
  u.searchParams.set('project_id', projectId);
  return u.href;
}

// ── Indexer requests, counted (Blockfrost is paid per request) ─────────────

const counts = { http: 0, wsConnections: 0 };
const base = (url: string) => {
  const u = new URL(url);
  return `${u.origin}${u.pathname}`;
};
const httpBase = base(indexerHttp);
const wsBase = base(indexerWs);
const fetch0 = globalThis.fetch;
globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (base(url) === httpBase) counts.http++;
  return fetch0(input, init);
}) as typeof fetch;
class CountingWebSocket extends WsWebSocket {
  constructor(url: string | URL, ...rest: unknown[]) {
    super(url, ...(rest as []));
    if (base(String(url)) === wsBase) counts.wsConnections++;
  }
}
(globalThis as { WebSocket?: unknown }).WebSocket = CountingWebSocket;

// As Passport's src/node/wallet.ts: fresh sockets per indexer request.
const cjsRequire = createRequire(import.meta.url);
const http = cjsRequire('node:http') as typeof import('node:http');
const https = cjsRequire('node:https') as typeof import('node:https');
http.globalAgent = new http.Agent({ keepAlive: false });
https.globalAgent = new https.Agent({ keepAlive: false });

// ── The wallet ─────────────────────────────────────────────────────────────

/** The master seed, as the relay reads its secret: mnemonicToSeedSync(words, '') for a mnemonic, else the hex seed. */
function masterSeed(): Uint8Array {
  const secret = mnemonic!.trim();
  if (/^(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{128})$/.test(secret)) return Buffer.from(secret, 'hex');
  const words = secret.split(/\s+/).join(' ');
  if (!validateMnemonic(words, english)) throw new Error('the secret is neither a BIP-39 English mnemonic nor a 32- or 64-byte hex seed');
  return mnemonicToSeedSync(words, '');
}

function roleSeeds() {
  const hd = HDWallet.fromSeed(masterSeed());
  if (hd.type !== 'seedOk') throw new Error('the seed is not a usable HD seed');
  const keys = hd.hdWallet.selectAccount(0).selectRoles([Roles.Zswap, Roles.NightExternal, Roles.Dust]).deriveKeysAt(0);
  hd.hdWallet.clear();
  if (keys.type !== 'keysDerived') throw new Error('key derivation failed');
  return keys.keys;
}

interface Snapshot {
  networkId: string;
  coinPublicKey: string;
  savedAt: string;
  shielded: string;
  unshielded: string;
  dust: string;
}

function readSnapshot(coinPublicKey: string): { snap: Snapshot; from: string } | undefined {
  for (const path of [stateFile, process.env.DEPOSIT_START_STATE?.trim()]) {
    if (!path || !existsSync(path)) continue;
    const snap = JSON.parse(readFileSync(path, 'utf8')) as Snapshot;
    if (snap.networkId !== networkId || snap.coinPublicKey !== coinPublicKey) throw new Error(`${path} is of another wallet or network`);
    return { snap, from: path === stateFile ? 'state file' : 'start state' };
  }
  return undefined;
}

async function openWallet() {
  const keys = roleSeeds();
  const coinPublicKey = ledger.ZswapSecretKeys.fromSeed(keys[Roles.Zswap]).coinPublicKey;
  const keystore = createKeystore({ kind: 'schnorr', secret: keys[Roles.NightExternal] }, networkId);
  const found = readSnapshot(coinPublicKey);
  const restored = { shielded: false, unshielded: false, dust: false };
  const facade = await WalletFacade.init({
    configuration: {
      networkId,
      indexerClientConnection: { indexerHttpUrl: keyed(indexerHttp), indexerWsUrl: keyed(indexerWs) },
      provingServerUrl: new URL(proofServer),
      relayURL: new URL(nodeWs),
      costParameters: { feeBlocksMargin: 100 },
      txHistoryStorage: new NoOpTransactionHistoryStorage(),
    },
    shielded: (c) => {
      const r = found ? ShieldedWallet(c).tryRestore(found.snap.shielded) : undefined;
      if (r?._tag === 'Right') return (restored.shielded = true), r.right;
      return ShieldedWallet(c).startWithSeed(keys[Roles.Zswap]);
    },
    unshielded: (c) => {
      const r = found ? UnshieldedWallet(c).tryRestore(found.snap.unshielded) : undefined;
      if (r?._tag === 'Right') return (restored.unshielded = true), r.right;
      return UnshieldedWallet(c).startWithPublicKey(PublicKey.fromKeyStore(keystore));
    },
    dust: (c) => {
      const r = found ? DustWallet(c).tryRestore(found.snap.dust) : undefined;
      if (r?._tag === 'Right') return (restored.dust = true), r.right;
      return DustWallet(c).startWithSeed(keys[Roles.Dust]);
    },
  });
  await facade.start({ shielded: keys[Roles.Zswap], unshielded: keys[Roles.NightExternal], dust: keys[Roles.Dust] });
  progress(`wallet started (${found ? `from the ${found.from}; restored ${JSON.stringify(restored)}` : 'from the start of the chain'})`);
  const signSegment = (payload: Uint8Array) => keystore.signDataAsync(payload);
  return { facade, coinPublicKey, signSegment, startedFrom: found?.from ?? 'chain start', restored };
}

type Wallet = Awaited<ReturnType<typeof openWallet>>;

async function synced(w: Wallet): Promise<FacadeState> {
  const started = Date.now();
  const timer = setInterval(() => progress(`syncing (${Math.round((Date.now() - started) / 1000)} s; indexer ${counts.http} HTTP, ${counts.wsConnections} WS)`), 30_000);
  try {
    // isSynced flaps early in a sync; a state that stays synced for 5 s is taken (Passport's syncWallet).
    return await Rx.firstValueFrom(w.facade.state().pipe(Rx.throttleTime(5_000), Rx.filter((s) => s.isSynced === true)));
  } finally {
    clearInterval(timer);
  }
}

function save(s: FacadeState, w: Wallet): void {
  const snap: Snapshot = {
    networkId,
    coinPublicKey: w.coinPublicKey,
    savedAt: new Date().toISOString(),
    shielded: s.shielded.serialize(),
    unshielded: s.unshielded.serialize(),
    dust: s.dust.serialize(),
  };
  writeFileSync(`${stateFile}.tmp`, JSON.stringify(snap), { mode: 0o600 });
  renameSync(`${stateFile}.tmp`, stateFile);
}

const SPECK_PER_DUST = 10n ** 15n;
function balances(s: FacadeState) {
  const text = (r: Record<string, bigint>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.toString()]));
  return {
    shieldedAddress: MidnightBech32m.encode(networkId, s.shielded.address).asString(),
    shielded: text(s.shielded.balances),
    unshielded: text(s.unshielded.balances),
    dust: (s.dust.balance(new Date()) / SPECK_PER_DUST).toString(),
  };
}

// ── The deposit ────────────────────────────────────────────────────────────

const hex32 = (name: string, v: string | undefined): string => {
  const clean = (v ?? '').trim().replace(/^0x/, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) throw new Error(`${name}: 64 hex characters`);
  return clean;
};

/** midnight-js providers whose wallet is this one: it balances the call with its own coins and DUST. */
function providers(w: Wallet, s: FacadeState) {
  const zkConfigProvider = new NodeZkConfigProvider<string>(accountZk);
  const states = new Map<string, unknown>();
  const signingKeys = new Map<string, unknown>();
  const privateStateProvider = {
    forContract: (address: string) => ({
      contractAddress: address,
      set: async (id: string, v: unknown) => void states.set(`${address}:${id}`, v),
      get: async (id: string) => states.get(`${address}:${id}`) ?? null,
      remove: async (id: string) => void states.delete(`${address}:${id}`),
      clear: async () => {
        for (const k of [...states.keys()]) if (k.startsWith(`${address}:`)) states.delete(k);
      },
    }),
    setSigningKey: async (address: string, k: unknown) => void signingKeys.set(address, k),
    getSigningKey: async (address: string) => signingKeys.get(address) ?? null,
    removeSigningKey: async (address: string) => void signingKeys.delete(address),
    clearSigningKeys: async () => signingKeys.clear(),
  };
  return createMidnightProviders({
    privateStateProvider,
    publicDataProvider: indexerPublicDataProvider({ queryURL: keyed(indexerHttp), subscriptionURL: keyed(indexerWs), webSocket: CountingWebSocket as never }),
    zkConfigProvider,
    proofProvider: httpClientProofProvider({ url: proofServer, zkConfigProvider }),
    walletProvider: createLedger9WalletProvider({
      getCoinPublicKey: () => s.shielded.coinPublicKey.toHexString(),
      getEncryptionPublicKey: () => s.shielded.encryptionPublicKey.toHexString(),
      async balanceTx(tx: ledger.Transaction<ledger.SignatureEnabled, ledger.Proof, ledger.PreBinding>, ttl?: Date) {
        const transactionTtl = ttl ?? new Date(Date.now() + 60_000);
        const handle = w.facade.adoptTransaction(tx.serialize(), 'Unbound');
        const recipe = await w.facade.balanceUnboundTransaction(handle, { ttl: transactionTtl });
        const finalized = await w.facade.finalizeRecipe(await w.facade.signRecipe(recipe, w.signSegment));
        return ledger.Transaction.deserialize('signature', 'proof', 'binding', finalized.serialize());
      },
    } as never),
    midnightProvider: createLedger9MidnightProvider(async (tx) =>
      (await w.facade.submitTransaction(w.facade.adoptTransaction(tx.serialize(), 'Finalized'))) as never),
    config: { networkId, ttlSeconds: 3600 },
  } as never);
}

async function deposit(w: Wallet, s: FacadeState, args: string[]) {
  const address = hex32('account address', args[0]);
  const encKey = hex32('account encryption key', args[1]);
  const color = hex32('token type', args[2]);
  if (!/^[1-9][0-9]*$/.test(args[3] ?? '')) throw new Error('amount: a whole number above 0');
  const amount = BigInt(args[3]!);
  const before = s.shielded.balances[color] ?? 0n;
  if (before < amount) throw new Error(`the wallet holds ${before} of that token type, less than ${amount}`);

  const coin = { nonce: new Uint8Array(randomBytes(32)), color: Buffer.from(color, 'hex'), value: amount };
  const entry = sealInboxEntry(Buffer.from(encKey, 'hex'), coin);
  const compiled = CompiledContract.make('account', Contract).pipe(
    CompiledContract.withWitnesses(makeWitnesses() as never),
    CompiledContract.withCompiledFileAssets(accountZk),
  );
  progress('connecting to the account');
  const account = await CustodyAccount.connect(providers(w, s), compiled, address);
  progress('proving, balancing and submitting deposit_shielded');
  const started = Date.now();
  const { txId } = await account.depositShielded(coin, entry);
  progress(`submitted ${txId}; waiting until the wallet has applied its spend`);
  const deadline = Date.now() + 10 * 60_000;
  let after = before;
  for (;;) {
    const now = await Rx.firstValueFrom(w.facade.state());
    after = now.shielded.balances[color] ?? 0n;
    if (now.isSynced && after <= before - amount) break;
    if (Date.now() > deadline) throw new Error(`the wallet still shows ${after} of the token type after 10 minutes`);
    await delay(5_000);
  }
  save(await synced(w), w);
  return {
    account: address,
    tokenType: color,
    amount: amount.toString(),
    txId,
    seconds: Math.round((Date.now() - started) / 1000),
    walletBefore: before.toString(),
    walletAfter: after.toString(),
  };
}

// ── Main ───────────────────────────────────────────────────────────────────

const [command, ...rest] = process.argv.slice(2);
if (command !== 'balance' && command !== 'deposit') {
  process.stderr.write('usage: deposit-shielded.mjs balance | deposit <account address> <account encryption key> <token type> <amount>\n');
  process.exit(2);
}
const t0 = Date.now();
const w = await openWallet();
const s = await synced(w);
save(s, w);
progress(`synced in ${Math.round((Date.now() - t0) / 1000)} s`);
const result =
  command === 'balance'
    ? { networkId, startedFrom: w.startedFrom, restored: w.restored, ...balances(s) }
    : { networkId, ...(await deposit(w, s, rest)), balancesAfter: balances(await Rx.firstValueFrom(w.facade.state())) };
process.stdout.write(`RESULT ${JSON.stringify({ ...result, syncSeconds: Math.round((Date.now() - t0) / 1000), indexerRequests: counts })}\n`);
await w.facade.stop();
process.exit(0);
