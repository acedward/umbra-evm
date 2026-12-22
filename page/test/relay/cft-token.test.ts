// A CftToken deploy and register from cft-client (midnight-js 5.0.1, ledger-v9 1.0.2, Compact 0.36.1, the user's proof
// server), balanced and submitted by a running relay: both are accepted, each included transaction is the one the
// relay balanced, and the fee paid is at most what its DUST spends declare. The relay's fee policy itself is
// midnight-relay's to test. Needs TEST_RELAY_URL and the rest of helpers/env.ts, and cft-client's build in
// TEST_CFT_CLIENT_DIR (README.md in this folder).

import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { bundleDriver, runDriver } from './helpers/driver.ts';
import { relayTarget, workDir } from './helpers/env.ts';
import { declaredIn } from './helpers/fees.ts';
import { dust, includedTx } from './helpers/indexer.ts';

const env = relayTarget();
const cftClientDir = env?.cftClientDir ?? '';
const built = cftClientDir !== '' && existsSync(path.join(cftClientDir, 'contract', 'managed', 'keys', 'register.prover'));
const skip = env === undefined ? 'no TEST_RELAY_URL' : !built ? `no cft-client build in TEST_CFT_CLIENT_DIR (${cftClientDir || 'unset'})` : false;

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

describe('a cft-client (midnight-js 5.0.1, ledger-v9 1.0.2) contract through the relay', { skip }, () => {
  let run: string;
  let driver: string;
  const results: Record<string, unknown> = { startedAt: new Date().toISOString() };

  before(async () => {
    run = workDir(env!.workDir, `cft-${new Date().toISOString().replace(/[:.]/g, '')}`);
    driver = bundleDriver({
      entry: 'cft/deploy-token.ts',
      outDir: path.join(run, 'bundle'),
      nodeModules: path.join(cftClientDir, 'node_modules'),
      alias: { '@cft': cftClientDir },
    });
  });

  after(() => {
    if (run) writeFileSync(path.join(run, 'results.json'), JSON.stringify(results, null, 2));
  });

  it('a CftToken deploy and its register call land through the relay', async () => {
    const r = await runDriver<DriverResult>(
      driver,
      {
        relayUrl: env!.relayUrl,
        token: env!.token,
        indexerHttp: env!.indexerHttp,
        indexerWs: env!.indexerWs,
        userProofServer: env!.userProofServer,
        cftClientDir,
        workDir: run,
        networkId: env!.networkId,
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
      const declared = declaredIn(x.raw);
      assert.ok(declared > 0n, 'the relay added a DUST spend');
      assert.ok(x.feeSpecks <= declared, 'the fee paid is at most the fee declared');
      indexed.push({ ...t, feeDust: dust(x.feeSpecks), declaredFeeDust: dust(declared), height: x.height });
    }
    results.indexed = indexed;
  });
});
