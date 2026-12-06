// Plan P1.4: a CftToken deploy and register, built and proved on cft-client's stack (midnight-js 5.0.1, ledger-v9
// 1.0.2, Compact 0.36.1, proof server 9.0.2), balanced and submitted by the relay on Passport's stack (ledger-v9
// 1.0.0-rc.5). The deploy lands: the relay reads 1.0.2's bytes and 1.0.2 reads the relay's. The register call is
// balanced too, but the localnet's node (2.1.0-rc.4, an older contract runtime than compact-runtime 0.21.0's) refuses
// it at application with `Custom error: 104` (InvalidError::Transcript), after it has verified the proofs and the
// binding. The test accepts that refusal or SUCCESS, and nothing else. Needs the localnet with the stock proof server
// and cft-client's build.

import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { bundleDriver, runDriver } from './helpers/driver.ts';
import { GENESIS_SEED, localnet } from './helpers/env.ts';
import { dust, waitForTx } from './helpers/indexer.ts';
import { startRelay, workDir, type RelayProcess } from './helpers/relay-process.ts';

const env = localnet();
const built = env !== undefined && existsSync(path.join(env.cftClientDir, 'contract', 'managed', 'keys', 'register.prover'));
const skip =
  env === undefined ? 'no localnet' : !built ? `no cft-client build at ${env.cftClientDir}` : !env.stockProofServer ? 'no stock proof server' : false;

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

describe("a cft-client (midnight-js 5.0.1, ledger-v9 1.0.2) transaction through the relay (ledger-v9 rc.5)", { skip }, () => {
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

  it('a CftToken deploy lands through the relay; the register call is balanced, then accepted or refused by the node', async () => {
    const r = await runDriver<DriverResult>(
      driver,
      {
        relayUrl: relay.url,
        token: TOKEN,
        indexerHttp: env!.indexerHttp,
        indexerWs: env!.indexerWs,
        userProofServer: env!.stockProofServer,
        cftClientDir: env!.cftClientDir,
        workDir: run,
      },
      path.join(run, 'driver.log'),
    );
    results.driver = r;
    assert.match(r.deploy.status, /SucceedEntirely/);
    if (r.register.refused !== undefined) {
      // Balanced by the relay (a proved 1.0.2 call deserialized and balanced), then refused by the node at
      // application: the node log line and the relay's 502, nothing else.
      assert.ok(r.register.balanced, 'the relay balanced the register call');
      assert.match(r.register.cause ?? '', /relay \/submit: 502 the node refused the transaction/);
      assert.ok(relay.raw.some((l) => /Invalid Transaction: Custom error: 104/.test(l)), 'the node refused it with 104 (Transcript)');
      assert.equal(r.transactions.length, 1, 'only the deploy was submitted');
    } else {
      assert.match(r.register.status ?? '', /SucceedEntirely/);
      assert.equal(r.transactions.length, 2);
    }
    const indexed = [];
    for (const t of r.transactions) {
      const x = await waitForTx(env!.indexerHttp, { identifier: t.txId });
      assert.equal(x.status, 'SUCCESS');
      indexed.push({ ...t, feeDust: dust(x.feeSpecks), height: x.height });
    }
    results.indexed = indexed;
  });
});
