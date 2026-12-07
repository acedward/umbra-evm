// A CftToken deploy and register from cft-client (midnight-js 5.0.1, ledger-v9 1.0.2, Compact 0.36.1, the user's proof
// server 9.0.2), balanced and submitted by the relay: both are accepted, and each DUST spend declares the default
// policy's fee, max(20 DUST, 1.8 × estimate). Needs the localnet and cft-client's build.

import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { bundleDriver, runDriver } from './helpers/driver.ts';
import { GENESIS_SEED, localnet } from './helpers/env.ts';
import { checkDeclared, DEFAULT_FLOOR_SPECKS, declaredIn } from './helpers/fees.ts';
import { dust, includedTx } from './helpers/indexer.ts';
import { startRelay, workDir, type RelayProcess } from './helpers/relay-process.ts';

const env = localnet();
const built = env !== undefined && existsSync(path.join(env.cftClientDir, 'contract', 'managed', 'keys', 'register.prover'));
const skip = env === undefined ? 'no localnet' : !built ? `no cft-client build at ${env.cftClientDir}` : false;

interface DriverResult {
  address: string;
  account: string;
  userProofServer: string;
  deploy: { ms: number; txId: string; status: string };
  register: { ms: number; txId?: string; status?: string; refused?: string; cause?: string; balanced?: { txHash: string } | null };
  transactions: {
    index: number;
    unboundBytes: number;
    balanceMs: number;
    ttlLeftAfterBalanceMs: number;
    finalizedBytes: number;
    submitMs: number;
    txId: string;
    txHash: string;
  }[];
}

const TOKEN = `cft-test-${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('')}`;

describe('a cft-client (midnight-js 5.0.1, ledger-v9 1.0.2) contract through the relay', { skip }, () => {
  let relay: RelayProcess;
  let run: string;
  let driver: string;
  const results: Record<string, unknown> = { startedAt: new Date().toISOString() };

  before(async () => {
    run = workDir(env!.workDir, `cft-${new Date().toISOString().replace(/[:.]/g, '')}`);
    driver = bundleDriver({
      entry: 'cft/deploy-token.ts',
      outDir: path.join(run, 'bundle'),
      nodeModules: path.join(env!.cftClientDir, 'node_modules'),
      alias: { '@cft': env!.cftClientDir },
    });
    relay = await startRelay({
      env: env!,
      stateDir: path.join(env!.workDir, 'cft-relay-state'),
      seed: GENESIS_SEED,
      extraEnv: { RELAY_TOKEN: TOKEN },
      logFile: path.join(run, 'relay.log'),
    });
  });

  after(async () => {
    if (relay) await relay.stop();
    if (run) writeFileSync(path.join(run, 'results.json'), JSON.stringify(results, null, 2));
  });

  it('a CftToken deploy and its register call land through the relay', async () => {
    const r = await runDriver<DriverResult>(
      driver,
      {
        relayUrl: relay.url,
        token: TOKEN,
        indexerHttp: env!.indexerHttp,
        indexerWs: env!.indexerWs,
        userProofServer: env!.userProofServer,
        cftClientDir: env!.cftClientDir,
        workDir: run,
      },
      path.join(run, 'driver.log'),
    );
    results.driver = r;
    assert.match(r.deploy.status, /SucceedEntirely/);
    assert.equal(r.register.refused, undefined, `the register call was refused: ${r.register.cause ?? r.register.refused}`);
    assert.match(r.register.status ?? '', /SucceedEntirely/);
    assert.equal(r.transactions.length, 2);
    const indexed = [];
    for (const t of r.transactions) {
      const x = await includedTx(env!.indexerHttp, t.txId);
      assert.equal(x.status, 'SUCCESS');
      assert.equal(x.hash, t.txHash, 'the transaction balanced is the one included');
      const balanced = relay.lines.filter((l) => l.msg === 'balanced' && l.txHash === t.txHash);
      assert.equal(balanced.length, 1, `one balance of ${t.txHash}`);
      const b = balanced[0]!;
      assert.equal(b.feeMultiplier, 1.8);
      const estimate = BigInt(String(b.estimatedFeeSpecks));
      const declared = BigInt(String(b.declaredFeeSpecks));
      const excess = checkDeclared(declared, DEFAULT_FLOOR_SPECKS, 1_800, estimate);
      assert.equal(declaredIn(x.raw), declared, 'the DUST spend on chain declares what the relay logged');
      assert.ok(x.feeSpecks <= declared, 'the fee paid is at most the fee declared');
      const submitted = relay.lines.filter((l) => l.msg === 'submitted' && l.txHash === t.txHash);
      assert.equal(submitted.length, 1);
      assert.equal(submitted[0]!.feeRetries, 0);
      indexed.push({
        ...t,
        feeDust: dust(x.feeSpecks),
        estimatedFeeDust: dust(estimate),
        declaredFeeDust: dust(declared),
        floorApplies: declared - excess === DEFAULT_FLOOR_SPECKS,
        excessSpecks: excess.toString(),
        height: x.height,
      });
    }
    results.indexed = indexed;
  });
});
