// Plan P1.3 step 2 and P1.5 step 1: a Passport account (PR 188, Compact 0.35.0) deployed through the relay with a
// SoftwareEvmWallet — 14 deploy transactions and the activation, every one balanced and submitted by the relay, the
// activation's circuit proved by the user's proof server. With Passport's proof server (9.0.0-rc.8) the account is
// made. The stock proof server (9.0.2) refuses the activation proof of this Compact 0.35.0 build ("k = 15 is too small
// for the given circuit"), so a page that names 9.0.2 needs Passport rebuilt with Compact 0.36 (questions file Q12);
// the second case checks that refusal. Needs the localnet and Passport's build.

import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { bundleDriver, runDriver } from './helpers/driver.ts';
import { proofCapture } from './helpers/proof-capture.ts';
import { GENESIS_SEED, localnet } from './helpers/env.ts';
import { dust, waitForTx } from './helpers/indexer.ts';
import { startRelay, workDir, type RelayProcess } from './helpers/relay-process.ts';

const env = localnet();
const passportBuilt = env !== undefined && existsSync(path.join(env.passportDir, 'contract', 'contracts', 'managed', 'account'));
const skip = env === undefined ? 'no localnet' : passportBuilt ? false : `no Passport build at ${env.passportDir}`;

interface DriverTx {
  index: number;
  balanceStartedAt: string;
  balanceMs: number;
  ttlLeftAfterBalanceMs: number;
  submitMs: number;
  txId: string;
  txHash: string;
}

interface DriverResult {
  address: string;
  evmAddress: string;
  userProofServer: string;
  deployMs: number;
  activationMs: number;
  totalMs: number;
  activationTxId: string | null;
  activationStatus: string;
  transactions: DriverTx[];
  onChain: {
    deviceCount: string;
    booted: boolean;
    authNonce: string;
    authority: { committee: number; threshold: number; counter: string };
    operations: number | string;
    deviceEntryAtCounter0: boolean | string;
  };
}

const TOKEN = `passport-test-${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('')}`;

describe('a Passport account deployed through the relay', { skip }, () => {
  let relay: RelayProcess;
  let run: string;
  let driver: string;
  const results: Record<string, unknown> = { startedAt: new Date().toISOString() };

  before(async () => {
    run = workDir(env!.workDir, `passport-${new Date().toISOString().replace(/[:.]/g, '')}`);
    driver = bundleDriver({
      entry: 'passport/deploy-account.ts',
      outDir: path.join(run, 'bundle'),
      nodeModules: path.join(env!.passportDir, 'contract', 'node_modules'),
      alias: { '@passport': path.join(env!.passportDir, 'contract') },
    });
    relay = await startRelay({
      env: env!,
      stateDir: path.join(env!.workDir, 'passport-relay-state'),
      seed: GENESIS_SEED,
      extraEnv: { RELAY_TOKEN: TOKEN },
      logFile: path.join(run, 'relay.log'),
    });
  });

  after(async () => {
    if (relay) await relay.stop();
    if (run) writeFileSync(path.join(run, 'results.json'), JSON.stringify(results, null, 2));
  });

  async function deployAccount(label: string, userProofServer: string) {
    const r = await runDriver<DriverResult>(
      driver,
      {
        relayUrl: relay.url,
        token: TOKEN,
        indexerHttp: env!.indexerHttp,
        indexerWs: env!.indexerWs,
        userProofServer,
        passportDir: env!.passportDir,
      },
      path.join(run, `driver-${label}.log`),
    );
    assert.equal(r.transactions.length, 15, 'the relay balanced and submitted 14 deploy transactions and the activation');
    assert.match(r.activationStatus, /SucceedEntirely/);
    const indexed = [];
    for (const t of r.transactions) {
      const x = await waitForTx(env!.indexerHttp, { identifier: t.txId });
      assert.equal(x.status, 'SUCCESS', `transaction ${t.index}`);
      // The relay answered every /balance with more than three quarters of the TTL left.
      assert.ok(t.ttlLeftAfterBalanceMs > 45_000, `transaction ${t.index}: ${t.ttlLeftAfterBalanceMs} ms of TTL left`);
      indexed.push({ ...t, feeDust: dust(x.feeSpecks), height: x.height });
    }
    assert.equal(r.onChain.deviceCount, '1');
    assert.equal(r.onChain.booted, true);
    assert.equal(r.onChain.authority.committee, 0, 'the maintenance authority is retired');
    assert.equal(r.onChain.deviceEntryAtCounter0, true);
    const feeDust = indexed.reduce((s, t) => s + t.feeDust, 0);
    results[label] = {
      userProofServer,
      address: r.address,
      deployMs: r.deployMs,
      activationMs: r.activationMs,
      totalMs: r.totalMs,
      feeDust,
      maxBalanceMs: Math.max(...indexed.map((t) => t.balanceMs)),
      maxSubmitMs: Math.max(...indexed.map((t) => t.submitMs)),
      minTtlLeftAfterBalanceMs: Math.min(...indexed.map((t) => t.ttlLeftAfterBalanceMs)),
      onChain: r.onChain,
      transactions: indexed,
    };
  }

  it("with Passport's proof server (9.0.0-rc.8) as the user's", async () => {
    await deployAccount('rc8', env!.userProofServer);
  });

  it("the stock proof server (9.0.2) as the user's refuses the activation proof of this 0.35.0 build (P1.5)", { skip: env?.stockProofServer ? false : 'no stock proof server in the stack' }, async () => {
    const capture = await proofCapture(env!.stockProofServer!);
    try {
      await assert.rejects(deployAccount('stock', capture.url), /Failed Proof Server response: .*code="400"/);
      const prove = capture.exchanges.filter((x) => x.route === '/prove');
      assert.equal(prove.length, 1, 'only the activation is proved by the user\'s proof server');
      assert.equal(prove[0]!.status, 400);
      assert.match(prove[0]!.text ?? '', /k = 15 is too small for the given circuit/);
      results.stock = { userProofServer: env!.stockProofServer, refused: true, exchanges: capture.exchanges };
    } finally {
      await capture.close();
    }
  });
});
