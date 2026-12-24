// The page host's settings, from the environment. The Blockfrost project id is the host's own
// (PAGE_HOST_BLOCKFROST_PROJECT_ID), read from the environment or from an env file; it is added to upstream indexer
// requests only and never appears in a log, an answer or an error. The page's settings (PAGE_HOST_PROOF_SERVER,
// PAGE_HOST_RELAY, PAGE_HOST_NETWORK) are the site's values for the page, which it uses unless the user changes them;
// they never hold a token or anything from the env file.
// PAGE_HOST_UMBRADB_URL is the UmbraDB whose holdings and chain routes the host forwards to. PAGE_HOST_TEE_* name an
// UmbraDB in a Veritee TEE instead: the page verifies its attestation and reaches it over the attested channel, and the
// host only relays (those hosts answer no browser origin). The two are exclusive, so the page never falls back from the
// attested UmbraDB to an unattested one. One of them is required: the page reads its accounts' coins from UmbraDB.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export interface HostConfig {
  /** A loopback address: 127.0.0.0/8 or ::1. */
  address: string;
  /**
   * The public origin a TLS reverse proxy serves the page at (`https://<name>`), whose `Host` and `Origin` the host
   * accepts besides its own loopback ones; unset when the page is reached on loopback only.
   */
  publicOrigin: URL | undefined;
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
  /** UmbraDB's base URL (its `/holdings` and `/evm-rpc` routes are under it), without a trailing slash; unset when none is forwarded to. */
  umbradbUrl: URL | undefined;
  /** An UmbraDB in a Veritee TEE, reached over its attested channel; unset when none is set. */
  tee: TeeConfig | undefined;
  /** The site's values for the page's settings, as `GET /host/config` gives them: only those set. */
  pageSettings: PageSettings;
}

/**
 * An attested UmbraDB: where its attestation server and its Warden are, and the registration the Warden checks the
 * attestation against (which must belong to the application id). The Warden reads the registry; the host reads none.
 */
export interface TeeConfig {
  /** `https://attestation.<domain>`: serves `/attestation.json` and the AKX channel under `/tee_attestation`. */
  attestationUrl: URL;
  /** The Warden the deployment is registered with; the page asks its `/dapps/verify_attestation`. */
  wardenUrl: URL;
  /** 64 hex: SHA-256 of the deployment's temenos_app_key. */
  applicationId: string;
  /** 64 hex: the deployment's registration (the Warden's `dapp_id`); each deployment has its own. */
  registrationId: string;
  /**
   * The registration as the public registry's explorer (veritee.io) keys it: `staging:<id>` for a registration in the
   * staging registry, the bare id for one in production. PAGE_HOST_TEE_REGISTRATION_ID gives it in this form.
   */
  registryKey: string;
}

/** The site's values for the page's settings: only those set. */
export interface PageSettings {
  proofServer?: string;
  relayUrl?: string;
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
function pageUrl(name: string, value: string): string {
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

/** The names these settings had when they were a test stack's values for a Config button. */
const RENAMED = [
  ['PAGE_HOST_TEST_PROOF_SERVER', 'PAGE_HOST_PROOF_SERVER'],
  ['PAGE_HOST_TEST_RELAY', 'PAGE_HOST_RELAY'],
  ['PAGE_HOST_TEST_NETWORK', 'PAGE_HOST_NETWORK'],
  ['PAGE_HOST_TEST_UMBRA', undefined],
] as const;

/** PAGE_HOST_PROOF_SERVER, PAGE_HOST_RELAY, PAGE_HOST_NETWORK: each optional; a bad value stops the host with its name. */
function loadPageSettings(env: Env): PageSettings {
  for (const [old, now] of RENAMED) {
    if (env[old]?.trim()) {
      throw new ConfigError(now ? `${old} is now ${now}` : `${old} is no longer used: the page has no mock UmbraDB`);
    }
  }
  const values: PageSettings = {};
  const urls = [['PAGE_HOST_PROOF_SERVER', 'proofServer'], ['PAGE_HOST_RELAY', 'relayUrl']] as const;
  for (const [name, key] of urls) {
    const value = env[name]?.trim();
    if (value) values[key] = pageUrl(name, value);
  }
  const network = env.PAGE_HOST_NETWORK?.trim();
  if (network) {
    if (!/^[a-z0-9-]{1,32}$/.test(network)) throw new ConfigError('PAGE_HOST_NETWORK must be 1 to 32 lower-case letters, digits or "-"');
    values.networkId = network;
  }
  return values;
}

const TEE_URLS = [
  ['PAGE_HOST_TEE_ATTESTATION_URL', 'attestationUrl'],
  ['PAGE_HOST_TEE_WARDEN_URL', 'wardenUrl'],
] as const;
const TEE_NAMES = [...TEE_URLS.map(([n]) => n), 'PAGE_HOST_TEE_APPLICATION_ID', 'PAGE_HOST_TEE_REGISTRATION_ID'];

/** 64 hex, lower case, from a value that may start with 0x. */
const hex64 = (name: string, value: string): string => {
  const v = value.replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(v)) throw new ConfigError(`${name} must be 64 hex digits`);
  return v;
};

/**
 * PAGE_HOST_TEE_*: none set, or all of them; the URLs https (http on loopback) without a query, the application id 64
 * hex, and the registration id 64 hex, after `staging:` for a registration in the staging registry.
 */
function loadTee(env: Env): TeeConfig | undefined {
  const names = TEE_NAMES;
  const set = names.filter((n) => env[n]?.trim());
  if (set.length === 0) return undefined;
  const missing = names.filter((n) => !set.includes(n));
  if (missing.length > 0) throw new ConfigError(`An attested UmbraDB needs all of ${names.join(', ')}; missing ${missing.join(', ')}`);
  const tee: Partial<Record<string, unknown>> = {};
  for (const [name, key] of TEE_URLS) {
    const u = upstreamUrl(name, env[name]!.trim().replace(/\/+$/, ''), ['https:', 'http:']);
    if (u.protocol === 'http:' && !isLoopback(u.hostname) && u.hostname !== 'localhost') throw new ConfigError(`${name} must be an https URL (http only on loopback, for a local test)`);
    if (u.search) throw new ConfigError(`${name} must not carry a query`);
    tee[key] = u;
  }
  if ((tee.attestationUrl as URL).pathname !== '/') throw new ConfigError('PAGE_HOST_TEE_ATTESTATION_URL must be the attestation host alone, as https://attestation.<domain>');
  tee.applicationId = hex64('PAGE_HOST_TEE_APPLICATION_ID', env.PAGE_HOST_TEE_APPLICATION_ID!.trim());
  const reg = env.PAGE_HOST_TEE_REGISTRATION_ID!.trim();
  const staging = /^staging:/i.test(reg);
  tee.registrationId = hex64('PAGE_HOST_TEE_REGISTRATION_ID', staging ? reg.slice('staging:'.length) : reg);
  tee.registryKey = `${staging ? 'staging:' : ''}${tee.registrationId}`;
  return tee as unknown as TeeConfig;
}

/** PAGE_HOST_PUBLIC_ORIGIN: an https origin (http only on loopback, for a local test), with no path, query or credentials. */
function loadPublicOrigin(env: Env): URL | undefined {
  const text = env.PAGE_HOST_PUBLIC_ORIGIN?.trim().replace(/\/+$/, '');
  if (!text) return undefined;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new ConfigError('PAGE_HOST_PUBLIC_ORIGIN is not a URL');
  }
  const local = isLoopback(u.hostname) || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new ConfigError('PAGE_HOST_PUBLIC_ORIGIN must be an https origin (http only on loopback, for a local test)');
  }
  if (u.pathname !== '/' || u.search || u.hash || u.username || u.password) {
    throw new ConfigError('PAGE_HOST_PUBLIC_ORIGIN must be an origin alone, as https://<name>, with no path, query or credentials');
  }
  return u;
}

export function loadConfig(env: Env = process.env): HostConfig {
  const address = env.PAGE_HOST_ADDRESS?.trim() || '127.0.0.1';
  if (!isLoopback(address)) throw new ConfigError('PAGE_HOST_ADDRESS must be a loopback address (127.x.x.x or ::1)');
  const publicOrigin = loadPublicOrigin(env);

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

  const tee = loadTee(env);
  if (tee && umbradbUrl) throw new ConfigError('Set PAGE_HOST_UMBRADB_URL or PAGE_HOST_TEE_*, not both: the page reaches one UmbraDB');
  if (!tee && !umbradbUrl) {
    throw new ConfigError('An UmbraDB is required: set PAGE_HOST_UMBRADB_URL, or PAGE_HOST_TEE_* for one in a TEE. The page reads its accounts\' coins from it');
  }

  return {
    address,
    publicOrigin,
    port: Number(portText),
    distDir: resolve(env.PAGE_HOST_DIST?.trim() || join(PAGE_DIR, 'dist')),
    circuitDir,
    cftCircuitDir,
    indexerHttp,
    indexerWs,
    projectId,
    umbradbUrl,
    tee,
    pageSettings: loadPageSettings(env),
  };
}
