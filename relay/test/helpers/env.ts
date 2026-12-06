// The localnet the tests run against. Either every TEST_* URL is set (a container on the compose network uses the
// service names), or AA00083_RUN_ENV names the localnet's run.env and the URLs are its 127.0.0.1 ports (a host run).

import { readFileSync } from 'node:fs';

export interface TestEnv {
  nodeUrl: string;
  indexerHttp: string;
  indexerWs: string;
  relayProofServer: string;
  userProofServer: string;
  /** The stock proof server (9.0.2), when the stack runs one. */
  stockProofServer: string | undefined;
  /** The build area's compiled fixtures (the counter contract), with a node_modules link to the relay's. */
  fixturesDir: string;
  /** Passport PR 188's build, with compiled keys (P1.3 step 2). */
  passportDir: string;
  /** cft-client's build (P1.4). */
  cftClientDir: string;
  /** Where the relay keeps its wallet state and the tests their logs. */
  workDir: string;
}

function runEnvPorts(path: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m && m[1]!.endsWith('_PORT')) out.set(m[1]!, m[2]!);
  }
  return out;
}

const BUILD = '/media/eddie/mn-nvme/00083-passport-cft-dapp';

export function localnet(): TestEnv | undefined {
  const e = process.env;
  const dirs = {
    fixturesDir: e.TEST_FIXTURES_DIR ?? `${BUILD}/relay-fixtures`,
    passportDir: e.TEST_PASSPORT_DIR ?? `${BUILD}/passport`,
    cftClientDir: e.TEST_CFT_CLIENT_DIR ?? `${BUILD}/cft-client`,
    workDir: e.TEST_WORK_DIR ?? `${BUILD}/relay-test-work`,
  };
  if (e.TEST_NODE_URL) {
    return {
      nodeUrl: e.TEST_NODE_URL,
      indexerHttp: e.TEST_INDEXER_HTTP!,
      indexerWs: e.TEST_INDEXER_WS!,
      relayProofServer: e.TEST_RELAY_PROOF_SERVER!,
      userProofServer: e.TEST_USER_PROOF_SERVER!,
      stockProofServer: e.TEST_STOCK_PROOF_SERVER,
      ...dirs,
    };
  }
  if (!e.AA00083_RUN_ENV) return undefined;
  const p = runEnvPorts(e.AA00083_RUN_ENV);
  const port = (name: string) => {
    const v = p.get(name);
    if (!v) throw new Error(`${e.AA00083_RUN_ENV} has no ${name}`);
    return v;
  };
  return {
    nodeUrl: `ws://127.0.0.1:${port('AA00083_NODE_PORT')}`,
    indexerHttp: `http://127.0.0.1:${port('AA00083_INDEXER_PORT')}/api/v4/graphql`,
    indexerWs: `ws://127.0.0.1:${port('AA00083_INDEXER_PORT')}/api/v4/graphql/ws`,
    relayProofServer: `http://127.0.0.1:${port('AA00083_PROOF_PORT')}`,
    userProofServer: `http://127.0.0.1:${port('AA00083_USER_PROOF_PORT')}`,
    stockProofServer: p.has('AA00083_STOCK_PROOF_PORT') ? `http://127.0.0.1:${p.get('AA00083_STOCK_PROOF_PORT')}` : undefined,
    ...dirs,
  };
}

/** The localnet's genesis-funded wallet: Passport's README sets WALLET_SEED to this 32-byte seed. */
export const GENESIS_SEED = '0000000000000000000000000000000000000000000000000000000000000001';
