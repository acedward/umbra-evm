// A Passport account (PR 188 built with passport-port/, Compact 0.36.1) deployed through a running relay with a
// SoftwareEvmWallet: 14 deploy transactions and the activation, every one balanced and submitted by the relay, the
// activation's circuit proved by the user's proof server. Needs TEST_RELAY_URL and the rest of helpers/env.ts, and the
// Passport build in TEST_PASSPORT_DIR (README.md in this folder).

import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { passportBundle, runDriver } from './helpers/driver.ts';
import { relayTarget, workDir } from './helpers/env.ts';
import { dust, waitForTx } from './helpers/indexer.ts';

const env = relayTarget();
const passportDir = env?.passportDir ?? '';
const passportBuilt = passportDir !== '' && existsSync(path.join(passportDir, 'contract', 'contracts', 'managed', 'account'));
const skip = env === undefined ? 'no TEST_RELAY_URL' : passportBuilt ? false : `no Passport build in TEST_PASSPORT_DIR (${passportDir || 'unset'})`;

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

describe('a Passport account deployed through the relay', { skip }, () => {
  let run: string;
  let driver: string;
  const results: Record<string, unknown> = { startedAt: new Date().toISOString() };

  before(async () => {
    run = workDir(env!.workDir, `passport-${new Date().toISOString().replace(/[:.]/g, '')}`);
    driver = passportBundle(passportDir, 'passport/deploy-account.ts', path.join(run, 'bundle'));
  });

  after(() => {
    if (run) writeFileSync(path.join(run, 'results.json'), JSON.stringify(results, null, 2));
  });

  async function deployAccount(label: string, userProofServer: string) {
    const r = await runDriver<DriverResult>(
      driver,
      {
        relayUrl: env!.relayUrl,
        token: env!.token,
        indexerHttp: env!.indexerHttp,
        indexerWs: env!.indexerWs,
        userProofServer,
        passportDir,
        networkId: env!.networkId,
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

  it("with the user's proof server", async () => {
    await deployAccount('account', env!.userProofServer);
  });
});
