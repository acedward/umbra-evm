// Relay tests that need no chain: the configuration rules (loopback only, secrets, origins) and the log redaction.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { generateMnemonic, mnemonicToSeedSync } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english.js';

import { ConfigError, loadConfig, loopbackHost, parseEnvFile, parseOrigin, seedFromSecret } from '../src/config.ts';
import { redact, registerSecret } from '../src/log.ts';
import { runRelayToExit } from './helpers/relay-process.ts';

const BASE = {
  RELAY_MNEMONIC: '0000000000000000000000000000000000000000000000000000000000000001',
  RELAY_NETWORK_ID: 'undeployed',
  RELAY_NODE: 'ws://127.0.0.1:1',
  RELAY_INDEXER_HTTP: 'http://127.0.0.1:1/api/v4/graphql',
  RELAY_INDEXER_WS: 'ws://127.0.0.1:1/api/v4/graphql/ws',
  RELAY_PROOF_SERVER: 'http://127.0.0.1:1',
  RELAY_STATE_DIR: '/nonexistent-relay-state',
};

describe('the relay listens on loopback only (FR-015)', () => {
  it('accepts 127.0.0.1, ::1 and localhost', () => {
    assert.equal(loopbackHost(undefined), '127.0.0.1');
    assert.equal(loopbackHost('127.0.0.1'), '127.0.0.1');
    assert.equal(loopbackHost('localhost'), '127.0.0.1');
    assert.equal(loopbackHost('::1'), '::1');
  });
  for (const host of ['0.0.0.0', '::', '192.168.100.82', '10.0.0.1', '127.0.0.2', 'example.com', '']) {
    it(`refuses ${JSON.stringify(host)}`, () => {
      assert.throws(() => loopbackHost(host), ConfigError);
    });
  }
  for (const host of ['0.0.0.0', '192.168.100.82']) {
    it(`the service exits with code 2 before binding when RELAY_HOST=${host}`, async () => {
      const { code, raw } = await runRelayToExit({ PATH: process.env.PATH ?? '', ...BASE, RELAY_HOST: host });
      assert.equal(code, 2);
      const line = JSON.parse(raw.at(-1)!);
      assert.equal(line.msg, 'configuration refused');
      assert.match(line.error, /loopback/);
      assert.ok(!raw.some((l) => /listening/.test(l)), 'it never listened');
    });
  }
});

describe('the relay mnemonic (FR-014)', () => {
  it('takes a BIP-39 phrase: seed = mnemonicToSeedSync(words, "")', () => {
    const words = generateMnemonic(english, 256);
    assert.deepEqual(seedFromSecret(words), mnemonicToSeedSync(words, ''));
    assert.deepEqual(seedFromSecret(`  ${words.toUpperCase().split(' ').join('\n')}  `), mnemonicToSeedSync(words, ''));
  });
  it('takes a 32- or 64-byte hex seed', () => {
    assert.equal(seedFromSecret('00'.repeat(31) + '01').length, 32);
    assert.equal(seedFromSecret('ab'.repeat(64)).length, 64);
  });
  it('refuses anything else without echoing it', () => {
    const words = generateMnemonic(english, 256).split(' ');
    words[23] = 'zzzz';
    for (const s of [words.join(' '), 'ab'.repeat(20), 'ab'.repeat(33)]) {
      assert.throws(
        () => seedFromSecret(s),
        (e: unknown) =>
          e instanceof ConfigError &&
          e.message === 'the relay mnemonic is neither a valid BIP-39 English mnemonic nor a 32- or 64-byte hex seed',
      );
    }
  });
  it('reads the mnemonic by name and RELAY_BLOCKFROST_PROJECT_ID from an env file, so a secrets file is never copied', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-offline-'));
    const words = generateMnemonic(english, 256);
    const file = path.join(dir, 'secrets.env');
    writeFileSync(
      file,
      `# test\nOTHER=1\nexport TEST_MNEMONIC="${words}"\nPSS_BLOCKFROST_PROJECT_ID=preprodSHAREDSHAREDSHARED0001\nRELAY_BLOCKFROST_PROJECT_ID=preprodTESTTESTTESTTESTTESTTESTTEST12\n`,
    );
    const { RELAY_MNEMONIC: _drop, ...rest } = BASE;
    const cfg = loadConfig({ ...rest, RELAY_SECRETS_ENV_FILE: file, RELAY_MNEMONIC_VAR: 'TEST_MNEMONIC' });
    assert.deepEqual(cfg.seed, mnemonicToSeedSync(words, ''));
    assert.equal(cfg.indexerHttpUrl, 'http://127.0.0.1:1/api/v4/graphql?project_id=preprodTESTTESTTESTTESTTESTTESTTEST12');
    assert.equal(cfg.indexerWsUrl, 'ws://127.0.0.1:1/api/v4/graphql/ws?project_id=preprodTESTTESTTESTTESTTESTTESTTEST12');
    assert.equal(redact('url https://x/preprodTESTTESTTESTTESTTESTTESTTEST12/graphql'), 'url https://x/[redacted]/graphql');
  });
  it('takes RELAY_BLOCKFROST_PROJECT_ID from the environment first, and only that setting', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-offline-'));
    const file = path.join(dir, 'secrets.env');
    writeFileSync(file, 'RELAY_BLOCKFROST_PROJECT_ID=preprodFROMFILEFROMFILE000001\n');
    const cfg = loadConfig({ ...BASE, RELAY_SECRETS_ENV_FILE: file, RELAY_BLOCKFROST_PROJECT_ID: 'preprodFROMENVFROMENV0000001' });
    assert.match(cfg.indexerHttpUrl, /\?project_id=preprodFROMENVFROMENV0000001$/);
    // Without the setting the URLs are used as given (a localnet indexer).
    assert.equal(loadConfig(BASE).indexerHttpUrl, BASE.RELAY_INDEXER_HTTP);
    // A key inside the URL is refused: the relay's key comes from its own setting only.
    assert.throws(() => loadConfig({ ...BASE, RELAY_INDEXER_HTTP: `${BASE.RELAY_INDEXER_HTTP}?project_id=preprodSHAREDSHARED0001` }), ConfigError);
    assert.throws(() => loadConfig({ ...BASE, RELAY_BLOCKFROST_PROJECT_ID: 'has space in it' }), ConfigError);
  });
  it('parses env files with export, quotes and comments', () => {
    const m = parseEnvFile('# c\nA=1\nexport B="two words"\nC=\'x\'\n bad line\nD = 4\n');
    assert.deepEqual([...m.entries()], [['A', '1'], ['B', 'two words'], ['C', 'x'], ['D', '4']]);
  });
});

describe('origins and redaction', () => {
  it('accepts exact origins and refuses paths or other schemes', () => {
    assert.equal(parseOrigin('http://localhost:5173'), 'http://localhost:5173');
    for (const bad of ['http://localhost:5173/', 'http://localhost:5173/page', 'ftp://x', 'localhost:5173', '*']) {
      assert.throws(() => parseOrigin(bad), ConfigError);
    }
  });
  it('redacts registered secrets wherever they appear, and refuses short ones', () => {
    registerSecret('token-0123456789abcdef');
    assert.equal(redact('{"a":"Bearer token-0123456789abcdef"}'), '{"a":"Bearer [redacted]"}');
    assert.throws(() => registerSecret('short'));
  });
  it('requires a token of at least 16 characters', () => {
    assert.throws(() => loadConfig({ ...BASE, RELAY_TOKEN: 'short-token' }), ConfigError);
    assert.equal(loadConfig({ ...BASE, RELAY_TOKEN: 'a-token-of-twenty-chars' }).token, 'a-token-of-twenty-chars');
  });
});
