// Where the relay suites run: a running midnight-relay (TEST_RELAY_URL) and the network it is on. The suites start no
// relay and no network; README.md in this folder says how to run both on a localnet. A suite skips itself when
// TEST_RELAY_URL is not set, or when the build it needs is missing.

import { mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

export interface RelayTarget {
  /** The running relay, synced, on `networkId`. */
  relayUrl: string;
  /** Its bearer token, when it requires one (TEST_RELAY_TOKEN_FILE). */
  token?: string;
  networkId: string;
  indexerHttp: string;
  indexerWs: string;
  /** The user's proof server: it proves every contract circuit. */
  userProofServer: string;
  /** Passport PR 188 built with passport-port/ (Compact 0.36.1), with its proving keys. */
  passportDir?: string;
  /** cft-client's build. */
  cftClientDir?: string;
  /** Where the suites write their bundles, logs and results. */
  workDir: string;
}

function need(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is required when TEST_RELAY_URL is set`);
  return v;
}

export function relayTarget(): RelayTarget | undefined {
  const e = process.env;
  const relayUrl = e.TEST_RELAY_URL?.trim().replace(/\/+$/, '');
  if (!relayUrl) return undefined;
  return {
    relayUrl,
    token: e.TEST_RELAY_TOKEN_FILE ? readFileSync(e.TEST_RELAY_TOKEN_FILE, 'utf8').trim() : undefined,
    networkId: e.TEST_NETWORK_ID?.trim() || 'undeployed',
    indexerHttp: need('TEST_INDEXER_HTTP'),
    indexerWs: need('TEST_INDEXER_WS'),
    userProofServer: need('TEST_USER_PROOF_SERVER'),
    passportDir: e.TEST_PASSPORT_DIR?.trim() || undefined,
    cftClientDir: e.TEST_CFT_CLIENT_DIR?.trim() || undefined,
    workDir: e.TEST_WORK_DIR?.trim() || path.join(tmpdir(), 'umbra-evm-relay-tests'),
  };
}

/** A new directory `<base>/<name>`. */
export function workDir(base: string, name: string): string {
  const d = path.join(base, name);
  mkdirSync(d, { recursive: true });
  return d;
}

/** `KEY=value` lines (an optional `export`, optional matching quotes), as midnight-relay reads its secrets file. */
export function parseEnvFile(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2]!;
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
    out.set(m[1]!, value);
  }
  return out;
}
