// The page host's settings, from the environment. The Blockfrost project id is the host's own
// (PAGE_HOST_BLOCKFROST_PROJECT_ID), read from the environment or from an env file; it is added to upstream indexer
// requests only and never appears in a log, an answer or an error. The test values are the addresses and the network
// of a running test stack, offered to the page's Config card; they never hold a token or anything from the env file.
// PAGE_HOST_UMBRADB_URL is the UmbraDB whose holdings-rest-api the host forwards to (optional).

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export interface HostConfig {
  /** A loopback address: 127.0.0.0/8 or ::1. */
  address: string;
  /** 0 picks a free port. */
  port: number;
  /** The built page (Vite's `dist/`). */
  distDir: string;
  /** `<passport build>/contract/contracts/managed/account`: keys, zkir, compiler. */
  circuitDir: string;
  /** `<UmbraCft build>/contract/managed`: keys, zkir, compiler; unset when the host serves no token build. */
  cftCircuitDir: string | undefined;
  /** The upstream GraphQL endpoint, without a key. */
  indexerHttp: URL;
  /** The upstream GraphQL subscription endpoint, without a key. */
  indexerWs: URL;
  /** The host's Blockfrost project id, if the upstream needs one. */
  projectId: string | undefined;
  /** UmbraDB's base URL (its holdings-rest-api is under it), without a trailing slash; unset when none is forwarded to. */
  umbradbUrl: URL | undefined;
  /** The values `GET /host/test-config` offers the page's Config card; undefined when none is set. */
  testValues: TestValues | undefined;
}

/** A test stack's values for the page's Config card: only those set. */
export interface TestValues {
  proofServer?: string;
  relayUrl?: string;
  umbraUrl?: string;
  networkId?: string;
}

type Env = Record<string, string | undefined>;

export const DEFAULT_INDEXER_HTTP = 'https://midnight-preprod.blockfrost.io/api/v0';
const PAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** KEY=value lines; `export`, comments, blank lines and matching quotes allowed. */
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

export function isLoopback(address: string): boolean {
  return address === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address);
}

function upstreamUrl(name: string, value: string, protocols: string[]): URL {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a URL`);
  }
  if (!protocols.includes(u.protocol)) throw new ConfigError(`${name} must be a ${protocols.join(' or ')} URL`);
  if (u.searchParams.has('project_id')) {
    throw new ConfigError(`${name} must not carry a project_id: the host reads its key from PAGE_HOST_BLOCKFROST_PROJECT_ID`);
  }
  if (u.username || u.password || u.hash) throw new ConfigError(`${name} must not carry credentials or a fragment`);
  return u;
}

/** An http or https URL with no credentials, query or fragment, without trailing slashes (as the page saves it). */
function testUrl(name: string, value: string): string {
  const v = value.replace(/\/+$/, '');
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ConfigError(`${name} is not a URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ConfigError(`${name} must be an http or https URL`);
  if (u.username || u.password || u.search || u.hash) throw new ConfigError(`${name} must not carry credentials, a query or a fragment`);
  return v;
}

/** PAGE_HOST_TEST_*: each optional; a bad value stops the host with the setting's name. */
function loadTestValues(env: Env): TestValues | undefined {
  const values: TestValues = {};
  const urls = [['PAGE_HOST_TEST_PROOF_SERVER', 'proofServer'], ['PAGE_HOST_TEST_RELAY', 'relayUrl'], ['PAGE_HOST_TEST_UMBRA', 'umbraUrl']] as const;
  for (const [name, key] of urls) {
    const value = env[name]?.trim();
    if (value) values[key] = testUrl(name, value);
  }
  const network = env.PAGE_HOST_TEST_NETWORK?.trim();
  if (network) {
    if (!/^[a-z0-9-]{1,32}$/.test(network)) throw new ConfigError('PAGE_HOST_TEST_NETWORK must be 1 to 32 lower-case letters, digits or "-"');
    values.networkId = network;
  }
  return Object.keys(values).length > 0 ? values : undefined;
}

export function loadConfig(env: Env = process.env): HostConfig {
  const address = env.PAGE_HOST_ADDRESS?.trim() || '127.0.0.1';
  if (!isLoopback(address)) throw new ConfigError('PAGE_HOST_ADDRESS must be a loopback address (127.x.x.x or ::1)');

  const portText = env.PAGE_HOST_PORT?.trim() || '8080';
  if (!/^\d+$/.test(portText) || Number(portText) > 65535) throw new ConfigError('PAGE_HOST_PORT must be a port number');

  const passportDir = env.PASSPORT_DIR?.trim();
  if (!passportDir) throw new ConfigError('PASSPORT_DIR is required: the Passport build whose circuit files the page uses');
  const circuitDir = join(resolve(passportDir), 'contract', 'contracts', 'managed', 'account');
  const cftDir = env.CFT_DIR?.trim();
  const cftCircuitDir = cftDir ? join(resolve(cftDir), 'contract', 'managed') : undefined;

  const indexerHttp = upstreamUrl('PAGE_HOST_INDEXER_HTTP', env.PAGE_HOST_INDEXER_HTTP?.trim() || DEFAULT_INDEXER_HTTP, ['http:', 'https:']);
  const wsDefault = new URL(indexerHttp);
  wsDefault.protocol = indexerHttp.protocol === 'https:' ? 'wss:' : 'ws:';
  wsDefault.pathname = `${wsDefault.pathname.replace(/\/$/, '')}/ws`;
  const indexerWs = upstreamUrl('PAGE_HOST_INDEXER_WS', env.PAGE_HOST_INDEXER_WS?.trim() || wsDefault.href, ['ws:', 'wss:']);

  let envFile: Map<string, string> | undefined;
  const envFilePath = env.PAGE_HOST_SECRETS_ENV_FILE?.trim();
  if (envFilePath) {
    try {
      envFile = parseEnvFile(readFileSync(envFilePath, 'utf8'));
    } catch {
      throw new ConfigError('PAGE_HOST_SECRETS_ENV_FILE cannot be read');
    }
  }
  const projectId = env.PAGE_HOST_BLOCKFROST_PROJECT_ID?.trim() || envFile?.get('PAGE_HOST_BLOCKFROST_PROJECT_ID')?.trim() || undefined;
  if (projectId !== undefined && !/^[A-Za-z0-9_-]{8,}$/.test(projectId)) {
    throw new ConfigError('PAGE_HOST_BLOCKFROST_PROJECT_ID must be at least 8 letters, digits, "-" or "_"');
  }

  const umbradbText = env.PAGE_HOST_UMBRADB_URL?.trim();
  let umbradbUrl: URL | undefined;
  if (umbradbText) {
    umbradbUrl = upstreamUrl('PAGE_HOST_UMBRADB_URL', umbradbText.replace(/\/+$/, ''), ['http:', 'https:']);
    if (umbradbUrl.search) throw new ConfigError('PAGE_HOST_UMBRADB_URL must not carry a query');
  }

  return {
    address,
    port: Number(portText),
    distDir: resolve(env.PAGE_HOST_DIST?.trim() || join(PAGE_DIR, 'dist')),
    circuitDir,
    cftCircuitDir,
    indexerHttp,
    indexerWs,
    projectId,
    umbradbUrl,
    testValues: loadTestValues(env),
  };
}
