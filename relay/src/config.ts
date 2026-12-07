// The relay's settings, read once from the environment. The secrets (mnemonic, token, Blockfrost project id) can come
// from the environment, from a file of their own, or from an env file (KEY=VALUE lines) such as
// /home/eddie/todo/Umbra/secrets.env, so that the secret is never copied. Every secret is registered for log redaction
// before anything is logged; the mnemonic itself never reaches the logger.

import { readFileSync } from 'node:fs';
import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english.js';

import { DEFAULT_FEE_POLICY, MULTIPLIER_MAX_MILLI, type FeePolicy } from './fee-policy.ts';
import { registerSecret } from './log.ts';

export interface RelayConfig {
  host: '127.0.0.1' | '::1';
  port: number;
  token: string | undefined;
  corsOrigins: readonly string[];
  networkId: string;
  /** The node's WebSocket URL (the facade submits through it). */
  nodeWsUrl: string;
  indexerHttpUrl: string;
  indexerWsUrl: string;
  /** The relay's own proof server: proves the DUST spend the relay adds, never a user's circuit. */
  proofServerUrl: string;
  stateDir: string;
  txTtlMs: number;
  dustWaitMs: number;
  /** The fee every DUST spend declares: `RELAY_FEE_FLOOR_DUST`, `RELAY_FEE_MULTIPLIER`, `RELAY_FEE_MULTIPLIER_CAP`. */
  feePolicy: FeePolicy;
  maxBodyBytes: number;
  saveIntervalMs: number;
  /** The wallet's master seed: 32 or 64 bytes. */
  seed: Uint8Array;
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

type Env = Readonly<Record<string, string | undefined>>;

/** Parses KEY=VALUE lines (optional `export `, optional matching quotes). Values are never logged. */
export function parseEnvFile(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2]!;
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    out.set(m[1]!, value);
  }
  return out;
}

function required(env: Env, name: string): string {
  const v = env[name];
  if (v === undefined || v.trim() === '') throw new ConfigError(`${name} is required`);
  return v.trim();
}

function intSetting<F extends number | undefined>(env: Env, name: string, fallback: F, min: number, max: number): number | F {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^\d+$/.test(raw.trim())) throw new ConfigError(`${name} must be a whole number`);
  const n = Number(raw.trim());
  if (n < min || n > max) throw new ConfigError(`${name} must be between ${min} and ${max}`);
  return n;
}

/** A decimal setting with at most `decimals` fractional digits, as an integer of 10^-decimals units. */
function decimalSetting(env: Env, name: string, fallback: bigint, decimals: number, what: string): bigint {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const m = new RegExp(`^(\\d+)(?:\\.(\\d{1,${decimals}}))?$`).exec(raw);
  if (!m) throw new ConfigError(`${name} must be ${what} of 0 or more, with at most ${decimals} decimals`);
  return BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt((m[2] ?? '').padEnd(decimals, '0') || '0');
}

/** The fee policy: a floor in DUST and a start multiplier up to a cap, the cap at most 10. */
export function feePolicySettings(env: Env): FeePolicy {
  const floorSpecks = decimalSetting(env, 'RELAY_FEE_FLOOR_DUST', DEFAULT_FEE_POLICY.floorSpecks, 15, 'a number of DUST');
  const capMilli = Number(decimalSetting(env, 'RELAY_FEE_MULTIPLIER_CAP', BigInt(DEFAULT_FEE_POLICY.capMilli), 3, 'a multiplier'));
  if (capMilli <= 0 || capMilli > MULTIPLIER_MAX_MILLI) {
    throw new ConfigError(`RELAY_FEE_MULTIPLIER_CAP must be above 0 and at most ${MULTIPLIER_MAX_MILLI / 1000}`);
  }
  const startMilli = Number(decimalSetting(env, 'RELAY_FEE_MULTIPLIER', BigInt(DEFAULT_FEE_POLICY.startMilli), 3, 'a multiplier'));
  if (startMilli <= 0) throw new ConfigError('RELAY_FEE_MULTIPLIER must be above 0');
  if (startMilli > capMilli) {
    throw new ConfigError(`RELAY_FEE_MULTIPLIER (${startMilli / 1000}) must not be above RELAY_FEE_MULTIPLIER_CAP (${capMilli / 1000})`);
  }
  return { floorSpecks, startMilli, capMilli };
}

/** Only loopback addresses: the relay is never reachable from another machine directly. */
export function loopbackHost(value: string | undefined): '127.0.0.1' | '::1' {
  const v = (value ?? '127.0.0.1').trim();
  if (v === '127.0.0.1' || v === 'localhost') return '127.0.0.1';
  if (v === '::1' || v === '[::1]') return '::1';
  throw new ConfigError(`RELAY_HOST must be a loopback address (127.0.0.1, ::1 or localhost), not ${JSON.stringify(v)}`);
}

function httpUrl(name: string, value: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ConfigError(`${name} must be an http(s) URL`);
  return value;
}

function wsUrl(name: string, value: string): string {
  let u: URL;
  try {
    u = new URL(value.replace(/^http/, 'ws'));
  } catch {
    throw new ConfigError(`${name} is not a URL`);
  }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') throw new ConfigError(`${name} must be a ws(s) or http(s) URL`);
  return u.toString();
}

function withProjectId(name: string, url: string, projectId: string | undefined): string {
  const u = new URL(url);
  if (u.searchParams.has('project_id')) {
    throw new ConfigError(`${name} must not carry a project_id: the relay reads its key from RELAY_BLOCKFROST_PROJECT_ID`);
  }
  if (projectId === undefined) return url;
  u.searchParams.set('project_id', projectId);
  return u.toString();
}

/** An origin exactly as a browser sends it: scheme, host and optional port, nothing else. */
export function parseOrigin(value: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new ConfigError(`RELAY_CORS_ORIGINS: ${JSON.stringify(value)} is not an origin`);
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.origin !== value) {
    throw new ConfigError(`RELAY_CORS_ORIGINS: ${JSON.stringify(value)} is not an origin (scheme://host[:port])`);
  }
  return value;
}

/**
 * The wallet's master seed from its secret: a BIP-39 English mnemonic (seed = mnemonicToSeedSync(words, ''), 64 bytes,
 * as Lace, cft-client and midnight-js testkit derive it) or a hex seed of 32 or 64 bytes (the localnet's genesis
 * wallet is the 32-byte seed 00…01). The secret is never echoed in an error.
 */
export function seedFromSecret(secret: string): Uint8Array {
  const s = secret.trim();
  if (/^[0-9a-fA-F]+$/.test(s) && (s.length === 64 || s.length === 128)) {
    const out = new Uint8Array(s.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
    return out;
  }
  const words = s.split(/\s+/).join(' ').toLowerCase();
  if (validateMnemonic(words, english)) return mnemonicToSeedSync(words, '');
  throw new ConfigError('the relay mnemonic is neither a valid BIP-39 English mnemonic nor a 32- or 64-byte hex seed');
}

export function loadConfig(env: Env = process.env): RelayConfig {
  const envFilePath = env.RELAY_SECRETS_ENV_FILE?.trim();
  let envFile: Map<string, string> | undefined;
  if (envFilePath) {
    try {
      envFile = parseEnvFile(readFileSync(envFilePath, 'utf8'));
    } catch {
      throw new ConfigError('RELAY_SECRETS_ENV_FILE cannot be read');
    }
  }
  const fromEnvFile = (varSetting: string): string | undefined => {
    const name = env[varSetting]?.trim();
    if (!name) return undefined;
    if (!envFile) throw new ConfigError(`${varSetting} needs RELAY_SECRETS_ENV_FILE`);
    const v = envFile.get(name);
    if (v === undefined || v === '') throw new ConfigError(`${varSetting}: the env file has no value for ${name}`);
    return v;
  };

  // The relay's own Blockfrost project id (one setting per component, never another's), from the
  // environment or else from the env file under the same name. Optional: a localnet indexer needs none.
  const projectId = env.RELAY_BLOCKFROST_PROJECT_ID?.trim() || envFile?.get('RELAY_BLOCKFROST_PROJECT_ID')?.trim() || undefined;
  if (projectId !== undefined) {
    if (!/^[A-Za-z0-9_-]{8,}$/.test(projectId)) {
      throw new ConfigError('RELAY_BLOCKFROST_PROJECT_ID must be at least 8 letters, digits, "-" or "_"');
    }
    registerSecret(projectId);
  }

  // Token.
  let token = env.RELAY_TOKEN?.trim() || undefined;
  if (!token && env.RELAY_TOKEN_FILE?.trim()) {
    try {
      token = readFileSync(env.RELAY_TOKEN_FILE.trim(), 'utf8').trim();
    } catch {
      throw new ConfigError('RELAY_TOKEN_FILE cannot be read');
    }
  }
  if (token !== undefined && token.length < 16) throw new ConfigError('the relay token must be at least 16 characters');
  registerSecret(token);

  // Indexer: the URLs carry no key; the project id is added as Blockfrost (and midnight-js) expect, ?project_id=<id>.
  const indexerHttp = withProjectId('RELAY_INDEXER_HTTP', httpUrl('RELAY_INDEXER_HTTP', required(env, 'RELAY_INDEXER_HTTP')), projectId);
  const indexerWs = withProjectId('RELAY_INDEXER_WS', wsUrl('RELAY_INDEXER_WS', required(env, 'RELAY_INDEXER_WS')), projectId);
  registerSecret(indexerHttp);
  registerSecret(indexerWs);

  // Mnemonic.
  let secret = env.RELAY_MNEMONIC;
  if (!secret && env.RELAY_MNEMONIC_FILE?.trim()) {
    try {
      secret = readFileSync(env.RELAY_MNEMONIC_FILE.trim(), 'utf8');
    } catch {
      throw new ConfigError('RELAY_MNEMONIC_FILE cannot be read');
    }
  }
  if (!secret) secret = fromEnvFile('RELAY_MNEMONIC_VAR');
  if (!secret) throw new ConfigError('RELAY_MNEMONIC, RELAY_MNEMONIC_FILE or RELAY_MNEMONIC_VAR is required');
  const seed = seedFromSecret(secret);

  const corsOrigins = (env.RELAY_CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean).map(parseOrigin);

  return {
    host: loopbackHost(env.RELAY_HOST),
    port: intSetting(env, 'RELAY_PORT', 0, 0, 65535),
    token,
    corsOrigins,
    networkId: required(env, 'RELAY_NETWORK_ID'),
    nodeWsUrl: wsUrl('RELAY_NODE', required(env, 'RELAY_NODE')),
    indexerHttpUrl: indexerHttp,
    indexerWsUrl: indexerWs,
    proofServerUrl: httpUrl('RELAY_PROOF_SERVER', required(env, 'RELAY_PROOF_SERVER')),
    stateDir: required(env, 'RELAY_STATE_DIR'),
    txTtlMs: intSetting(env, 'RELAY_TX_TTL_MS', 60_000, 15_000, 3_600_000),
    dustWaitMs: intSetting(env, 'RELAY_DUST_WAIT_MS', 30_000, 0, 600_000),
    feePolicy: feePolicySettings(env),
    maxBodyBytes: intSetting(env, 'RELAY_MAX_BODY_BYTES', 8 * 1024 * 1024, 1024, 64 * 1024 * 1024),
    saveIntervalMs: intSetting(env, 'RELAY_SAVE_INTERVAL_MS', 60_000, 1_000, 3_600_000),
    seed,
  };
}

/** The scheme, host and port of a URL: what the logs may say about an endpoint. */
export function originOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '[unparsable URL]';
  }
}
