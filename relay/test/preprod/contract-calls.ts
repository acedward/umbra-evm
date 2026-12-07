// Which contract calls a network accepts through a running relay, from two client stacks:
//   counter  a Compact 0.35.0 counter on the relay's own packages (midnight-js 5.0.0-rc.2, ledger-v9 1.0.0-rc.5; the
//            fixture of test/relay.test.ts): deployed through POST /balance and /submit, then one `increment` through
//            POST /relay;
//   cft      a CftToken on cft-client's stack (Compact 0.36.1, midnight-js 5.0.1, ledger-v9 1.0.2): deployed, then
//            `register` called (test/cft/deploy-token.ts).
// Every transaction is recorded with the indexer's result and block; a refused call with the relay's answer. Writes
// `<TEST_WORK_DIR>/results.json` and prints one line per transaction. Exit 0 when every part ran to its end, whatever
// the node answered.
//
// Not part of `npm test`: it spends the relay's DUST (four transactions). Run it from relay/ with Node 24:
//   node --disable-warning=ExperimentalWarning test/preprod/contract-calls.ts
// Settings (environment):
//   TEST_RELAY_URL, TEST_RELAY_TOKEN_FILE   the running relay (synced) and its bearer token
//   TEST_INDEXER_HTTP, TEST_INDEXER_WS      the indexer's URLs, without a key
//   PAGE_HOST_BLOCKFROST_PROJECT_ID         the client side's own indexer key, from the environment or else from
//                                           TEST_SECRETS_ENV_FILE
//   TEST_USER_PROOF_SERVER                  proves the counter's circuit (a proof server for Compact 0.35.0)
//   TEST_STOCK_PROOF_SERVER                 proves the CftToken's circuits (the stock 9.0.2)
//   TEST_FIXTURES_DIR                       the compiled counter (test/fixtures/counter.compact), with its keys
//   TEST_CFT_CLIENT_DIR                     cft-client's build, with its keys
//   TEST_WORK_DIR                           a new directory for this run: bundle, logs, results
//   TEST_NETWORK_ID                         default `preprod`
//   TEST_ONLY                               `counter` or `cft` to run one part

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createUnprovenCallTx, deployContract } from '@midnight-ntwrk/midnight-js-contracts';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { setNetworkId } from '@midnight-ntwrk/midnight-js-network-id';

import { parseEnvFile } from '../../src/config.ts';
import { counterModule, counterProviders } from '../helpers/counter-client.ts';
import { bundleDriver, runDriver } from '../helpers/driver.ts';
import type { TestEnv } from '../helpers/env.ts';
import { keyedIndexer } from '../helpers/keyed-indexer.ts';

const e = process.env;
function need(name: string): string {
  const v = e[name]?.trim();
  if (!v) throw new Error(`${name} is required`);
  return v;
}

const relayUrl = need('TEST_RELAY_URL');
const token = e.TEST_RELAY_TOKEN_FILE ? readFileSync(e.TEST_RELAY_TOKEN_FILE, 'utf8').trim() : undefined;
const indexerHttp = need('TEST_INDEXER_HTTP');
const indexerWs = need('TEST_INDEXER_WS');
const work = need('TEST_WORK_DIR');
const networkId = e.TEST_NETWORK_ID?.trim() || 'preprod';
const only = e.TEST_ONLY?.trim();
if (only !== undefined && only !== 'counter' && only !== 'cft') throw new Error('TEST_ONLY is `counter` or `cft`');
const runCounter = only !== 'cft';
const runCft = only !== 'counter';
const userProofServer = runCounter ? need('TEST_USER_PROOF_SERVER') : '';
const fixturesDir = runCounter ? need('TEST_FIXTURES_DIR') : '';
const stockProofServer = runCft ? need('TEST_STOCK_PROOF_SERVER') : '';
const cftClientDir = runCft ? need('TEST_CFT_CLIENT_DIR') : '';

const key =
  e.PAGE_HOST_BLOCKFROST_PROJECT_ID?.trim() ||
  (e.TEST_SECRETS_ENV_FILE ? parseEnvFile(readFileSync(e.TEST_SECRETS_ENV_FILE, 'utf8')).get('PAGE_HOST_BLOCKFROST_PROJECT_ID')?.trim() : undefined);
// The cft driver inherits the key and the token through the environment, never on a command line.
if (key) process.env.INDEXER_PROJECT_ID = key;
if (token) process.env.RELAY_BEARER_TOKEN = token;
const indexer = keyedIndexer(indexerHttp, indexerWs);
(globalThis as { WebSocket?: unknown }).WebSocket = indexer.WebSocket;
setNetworkId(networkId as never);

if (existsSync(path.join(work, 'results.json'))) throw new Error(`${work} already holds a run: use a new directory`);
mkdirSync(work, { recursive: true });

const say = (msg: string) => process.stdout.write(`${new Date().toISOString()} ${msg}\n`);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

// `fetch` is undici's, which the counting at the http/https modules does not see: count the indexer's requests here.
const indexerHost = new URL(indexerHttp).hostname;
const nodeFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (new URL(url).hostname === indexerHost) indexer.counts.httpRequests++;
  return nodeFetch(input, init);
}) as typeof fetch;

async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(indexer.httpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      });
      const j = (await res.json()) as { data?: T; errors?: unknown };
      if (j.errors) throw new Error(`indexer: ${JSON.stringify(j.errors)}`);
      return j.data as T;
    } catch (err) {
      if (attempt >= 3) throw err;
      await delay(1_000 * attempt);
    }
  }
}

interface IndexedTx {
  identifier: string;
  hash: string;
  status: string;
  feeSpecks: string;
  height: number;
  blockTime: string;
}

async function indexedTx(identifier: string, timeoutMs = 180_000): Promise<IndexedTx> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const d = await gql<{ transactions: any[] }>(
      `query($offset: TransactionOffset!) { transactions(offset: $offset) {
        hash ... on RegularTransaction { fee transactionResult { status } block { height timestamp } } } }`,
      { offset: { identifier } },
    );
    const t = d.transactions?.[0];
    if (t?.transactionResult) {
      return {
        identifier,
        hash: t.hash,
        status: t.transactionResult.status,
        feeSpecks: String(t.fee ?? '0'),
        height: t.block.height,
        blockTime: new Date(Number(t.block.timestamp)).toISOString(),
      };
    }
    if (Date.now() > deadline) throw new Error(`the indexer did not report ${identifier} within ${timeoutMs} ms`);
    await delay(2_000);
  }
}

async function relayFetch(route: string, body?: unknown): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${relayUrl}${route}`, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) };
}

/** Waits until the relay has nothing pending (its last DUST spend applied), then returns its balances and counters. */
async function relayIdle(timeoutMs = 180_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { status, json: s } = await relayFetch('/status');
    if (status !== 200) throw new Error(`relay /status answered ${status}`);
    if (s.synced && s.pendingTransactions === 0 && s.coins?.dustPending === 0) {
      return { at: new Date().toISOString(), dustSpecks: s.balances.dustSpecks, coins: s.coins, relay: s.relay };
    }
    if (Date.now() > deadline) throw new Error('the relay did not become idle');
    await delay(3_000);
  }
}

/** The midnight-js indexer provider (rc.2) on the keyed URLs; a dropped HTTP response is retried, as Passport's client does. */
function keyedPublicDataProvider(): any {
  const pdp: any = indexerPublicDataProvider(indexer.httpUrl, indexer.wsUrl, indexer.WebSocket as never);
  for (const name of ['watchForTxData', 'watchForDeployTxData']) {
    const fn = pdp[name].bind(pdp);
    pdp[name] = async (...a: unknown[]) => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await fn(...a);
        } catch (err) {
          if (attempt > 3 || !/Premature close/.test(String(err))) throw err;
          await delay(500 * attempt);
        }
      }
    };
  }
  return pdp;
}

const results: Record<string, any> = { networkId, startedAt: new Date().toISOString(), parts: only ?? 'counter, cft' };
const save = () => writeFileSync(path.join(work, 'results.json'), JSON.stringify({ ...results, indexerRequests: indexer.counts }, null, 2));
results.relayBefore = await relayIdle(10_000);
save();

if (runCounter) {
  const env = { fixturesDir, userProofServer, indexerHttp: indexer.httpUrl, indexerWs: indexer.wsUrl } as TestEnv;
  const relay = { url: relayUrl, token };
  const { compiled } = await counterModule(env);
  const { providers, submitted } = await counterProviders(env, relay, userProofServer);
  providers.publicDataProvider = keyedPublicDataProvider();
  const counter: Record<string, any> = { stack: 'Compact 0.35.0, midnight-js 5.0.0-rc.2, ledger-v9 1.0.0-rc.5', proofServer: userProofServer };
  results.counter = counter;

  say('counter: deploy (POST /balance, POST /submit)');
  const t0 = Date.now();
  const deployed: any = await deployContract(providers, { compiledContract: compiled } as any);
  counter.address = String(deployed.deployTxData.public.contractAddress);
  counter.deploy = { ms: Date.now() - t0, submitted, ...(await indexedTx(String(deployed.deployTxData.public.txId))) };
  say(`counter: deploy ${counter.deploy.status} at block ${counter.deploy.height}`);
  save();
  await relayIdle();

  say('counter: increment (POST /relay)');
  const unproven: any = await createUnprovenCallTx(providers, {
    compiledContract: compiled,
    contractAddress: counter.address,
    circuitId: 'increment',
  } as any);
  const t1 = Date.now();
  const proved: any = await providers.proofProvider.proveTx({ version: 'v9', tx: unproven.private.unprovenTx });
  const proveMs = Date.now() - t1;
  const t2 = Date.now();
  const r = await relayFetch('/relay', { tx: hex(proved.tx.serialize()) });
  counter.increment = { proveMs, relayMs: Date.now() - t2, relayStatus: r.status, relayAnswer: r.json };
  if (r.status === 200) counter.increment.indexed = await indexedTx(r.json.txId);
  say(`counter: increment answered ${r.status}${counter.increment.indexed ? ` ${counter.increment.indexed.status} at block ${counter.increment.indexed.height}` : `: ${JSON.stringify(r.json)}`}`);
  save();
  counter.relayAfter = await relayIdle();
  save();
}

if (runCft) {
  const cft: Record<string, any> = { stack: 'Compact 0.36.1, midnight-js 5.0.1, ledger-v9 1.0.2', proofServer: stockProofServer };
  results.cft = cft;
  const driver = bundleDriver({
    entry: 'cft/deploy-token.ts',
    outDir: path.join(work, 'cft-bundle'),
    nodeModules: path.join(cftClientDir, 'node_modules'),
    alias: { '@cft': cftClientDir },
  });
  say('cft: deploy, then register');
  const r: any = await runDriver(
    driver,
    { relayUrl, indexerHttp, indexerWs, userProofServer: stockProofServer, cftClientDir, workDir: work, networkId },
    path.join(work, 'cft-driver.log'),
  );
  cft.driver = r;
  cft.deploy = await indexedTx(r.deploy.txId);
  say(`cft: deploy ${cft.deploy.status} at block ${cft.deploy.height}`);
  if (r.register.txId) cft.register = await indexedTx(r.register.txId);
  say(`cft: register ${cft.register ? `${cft.register.status} at block ${cft.register.height}` : `refused: ${r.register.refused}`}`);
  save();
  cft.relayAfter = await relayIdle();
  save();
}

results.endedAt = new Date().toISOString();
save();
say('done');
process.exit(0);
