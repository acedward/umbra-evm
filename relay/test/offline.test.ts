// Relay tests that need no chain: the configuration rules (loopback only, secrets, origins), the log redaction, the
// decoding of the DUST roots the indexer reports, and the fee margin.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { LedgerParameters } from '@midnightntwrk/ledger-v9';
import { ScaleBigInt } from '@midnightntwrk/wallet-sdk-address-format';
import { generateMnemonic, mnemonicToSeedSync } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english.js';

import { ConfigError, loadConfig, loopbackHost, parseEnvFile, parseOrigin, seedFromSecret } from '../src/config.ts';
import { FEE_BLOCKS_MARGIN_MAX, feeMargin, readMaxPriceAdjustment } from '../src/fee-margin.ts';
import { redact, registerSecret } from '../src/log.ts';
import { nodeRefusal, refusalText } from '../src/node-refusal.ts';
import { scaleCompactHex } from '../src/scale.ts';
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

describe("the indexer's DUST roots (SCALE compact)", () => {
  it('decodes what the wallet SDK encodes, in all four modes', () => {
    const samples = [0n, 1n, 63n, 64n, 16_383n, 16_384n, 2n ** 30n - 1n, 2n ** 30n, 2n ** 255n - 19n, 2n ** 256n - 1n];
    for (let i = 0; i < 50; i++) samples.push(BigInt(`0x${Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('hex')}`));
    for (const n of samples) assert.equal(scaleCompactHex(ScaleBigInt.encode(n).toString('hex')), n);
    // A root as the localnet indexer reported it (first byte 0x73: 32 little-endian bytes follow).
    const root = '7300b28e665dcb2d28cafa851c5169d675e17d86d16d5333e74572a7241eebea0a';
    assert.equal(ScaleBigInt.encode(scaleCompactHex(root)!).toString('hex'), root);
  });
  it('refuses text that is not a SCALE compact integer', () => {
    for (const t of ['', 'zz', '7', '73', '7300', 'fc00', '0101ff', '02000000ff']) assert.equal(scaleCompactHex(t), undefined);
  });
});

/** An indexer stand-in that answers every GraphQL request with `body`. */
async function fakeIndexer(body: unknown): Promise<{ url: string; requests: () => number; close: () => Promise<void> }> {
  let requests = 0;
  const server: Server = createServer((req, res) => {
    requests++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/api/v4/graphql`,
    requests: () => requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe('the fee margin', () => {
  // Preprod's largest price rise per block (its latest block's ledger parameters, which equal the ledger's initial
  // parameters): about 4.6 %.
  const PREPROD = LedgerParameters.initialParameters().maxPriceAdjustment();

  it("gives 13 blocks for Preprod's price rise, about 1.79 times the fee", () => {
    assert.ok(Math.abs(PREPROD - 1.046) < 0.001, `Preprod's rise per block is ${PREPROD}`);
    const m = feeMargin(PREPROD);
    assert.equal(m.blocks, 13);
    assert.equal(m.source, 'ledger');
    assert.ok(m.factor > 1.79 && m.factor <= 1.8, `factor ${m.factor}`);
    assert.ok(PREPROD ** 14 > 1.8, 'one block more would pass 1.8');
  });
  it('caps a tiny price rise, and a ledger that allows none, at 20 blocks', () => {
    assert.equal(FEE_BLOCKS_MARGIN_MAX, 20);
    assert.equal(feeMargin(1.0001).blocks, 20);
    assert.equal(feeMargin(1).blocks, 20);
    assert.equal(feeMargin(1).factor, 1);
  });
  it('declares at most 1.8 times the fee for any rise', () => {
    for (const f of [1.001, 1.01, 1.03, 1.046, 1.1, 1.5, 1.8, 2, 10]) {
      const m = feeMargin(f);
      assert.ok(m.factor <= 1.8 + 1e-12 && (m.blocks === 20 || f ** (m.blocks + 1) > 1.8), `rise ${f}: ${m.blocks} blocks`);
    }
  });
  it('takes RELAY_FEE_BLOCKS_MARGIN from 0 to 20 as given', () => {
    for (const n of [0, 5, 20]) {
      const m = feeMargin(PREPROD, n);
      assert.deepEqual([m.blocks, m.source], [n, 'RELAY_FEE_BLOCKS_MARGIN']);
      assert.equal(m.factor, PREPROD ** n);
    }
    assert.equal(loadConfig(BASE).feeBlocksMargin, undefined);
    assert.equal(loadConfig({ ...BASE, RELAY_FEE_BLOCKS_MARGIN: '20' }).feeBlocksMargin, 20);
    assert.equal(loadConfig({ ...BASE, RELAY_FEE_BLOCKS_MARGIN: '0' }).feeBlocksMargin, 0);
  });
  it('refuses RELAY_FEE_BLOCKS_MARGIN above 20', () => {
    for (const v of ['21', '100']) {
      assert.throws(() => loadConfig({ ...BASE, RELAY_FEE_BLOCKS_MARGIN: v }), (e: unknown) => e instanceof ConfigError && /RELAY_FEE_BLOCKS_MARGIN must be between 0 and 20/.test(e.message));
    }
    assert.throws(() => loadConfig({ ...BASE, RELAY_FEE_BLOCKS_MARGIN: '1.5' }), ConfigError);
    assert.throws(() => feeMargin(PREPROD, 21));
  });
  it('the service exits with code 2 before reading the chain when RELAY_FEE_BLOCKS_MARGIN=21', async () => {
    const { code, raw } = await runRelayToExit({ PATH: process.env.PATH ?? '', ...BASE, RELAY_FEE_BLOCKS_MARGIN: '21' });
    assert.equal(code, 2);
    const line = JSON.parse(raw.at(-1)!);
    assert.equal(line.msg, 'configuration refused');
    assert.match(line.error, /RELAY_FEE_BLOCKS_MARGIN must be between 0 and 20/);
  });
  it('refuses a price rise that is not a factor of 1 or more', () => {
    for (const f of [Number.NaN, 0.95, 0, -1, Number.POSITIVE_INFINITY]) assert.throws(() => feeMargin(f));
  });
  it("reads the rise from the ledger parameters of the indexer's latest block", async () => {
    const hex = Buffer.from(LedgerParameters.initialParameters().serialize()).toString('hex');
    const indexer = await fakeIndexer({ data: { block: { height: 42, protocolVersion: 22000, ledgerParameters: hex } } });
    try {
      assert.deepEqual(await readMaxPriceAdjustment(indexer.url), { maxPriceAdjustment: PREPROD, height: 42 });
      assert.equal(indexer.requests(), 1);
    } finally {
      await indexer.close();
    }
  });
  it('throws when the indexer gives no ledger parameters, after trying again', async () => {
    const indexer = await fakeIndexer({ data: { block: null } });
    try {
      await assert.rejects(readMaxPriceAdjustment(indexer.url, 2), /no ledger parameters/);
      assert.equal(indexer.requests(), 2);
    } finally {
      await indexer.close();
    }
  });
  it('the service exits with code 3 before syncing when it cannot read the rise', async () => {
    const indexer = await fakeIndexer({ data: { block: { height: 1, ledgerParameters: 'not hex' } } });
    try {
      const { code, raw } = await runRelayToExit({
        PATH: process.env.PATH ?? '',
        ...BASE,
        RELAY_INDEXER_HTTP: indexer.url,
        RELAY_STATE_DIR: mkdtempSync(path.join(tmpdir(), 'relay-margin-')),
      }, 60_000);
      assert.equal(code, 3);
      const line = JSON.parse(raw.at(-1)!);
      assert.match(line.msg, /largest fee price rise per block/);
      assert.ok(!raw.some((l) => /wallet synced|listening/.test(l)), 'it never synced or listened');
    } finally {
      await indexer.close();
    }
  });
});

describe("the node's answer to a refused transaction", () => {
  // The wallet SDK's rejection, as `Effect.runPromise` produces it with wallet-sdk-capabilities 4.0.1 and effect 3.22:
  // a FiberFailure whose cause (under a registered symbol) fails with the facade's SubmissionError, whose cause is the
  // node client's SubmissionError, whose cause is polkadot.js's RpcError.
  function rejection(nodeError: unknown): Error {
    const e = new Error('Transaction submission error');
    e.name = '(FiberFailure) SubmissionError';
    Object.defineProperty(e, Symbol.for('effect/Runtime/FiberFailure/Cause'), {
      value: {
        _tag: 'Fail',
        error: {
          _tag: 'SubmissionError',
          message: 'Transaction submission error',
          cause: { _tag: 'SubmissionError', message: 'Transaction submission failed', cause: nodeError },
        },
      },
    });
    return e;
  }
  const rpcError = (message: string, code: number, data?: string) => Object.assign(new Error(message), { name: 'RpcError', code, data });

  it('finds the pool refusal: its code, message and data', () => {
    const r = nodeRefusal(rejection(rpcError('1010: Invalid Transaction: Custom error: 104', 1010, 'Custom error: 104')));
    assert.deepEqual(r, { code: 1010, message: '1010: Invalid Transaction: Custom error: 104', data: 'Custom error: 104' });
    assert.equal(refusalText(r!), '1010: Invalid Transaction: Custom error: 104');
  });

  it('finds it in a bare SubmissionError and in an AggregateError too', () => {
    const bare = { _tag: 'SubmissionError', message: 'x', cause: { _tag: 'SubmissionError', cause: rpcError('1012: Transaction is temporarily banned', 1012) } };
    assert.equal(nodeRefusal(bare)?.code, 1012);
    const aggregate = new AggregateError([rejection(rpcError('1014: Priority is too low', 1014)), new Error('release failed')], 'both');
    assert.equal(nodeRefusal(aggregate)?.code, 1014);
  });

  it('reports a refusal from the status stream by its kind', () => {
    const r = nodeRefusal(rejection({ _tag: 'TransactionInvalidError', message: 'Transaction is invalid and was rejected by the node' }));
    assert.deepEqual(r, { kind: 'TransactionInvalidError', message: 'Transaction is invalid and was rejected by the node' });
    assert.equal(refusalText(r!), 'TransactionInvalidError: Transaction is invalid and was rejected by the node');
  });

  it('finds nothing in an error without a node answer, and ignores string codes', () => {
    assert.equal(nodeRefusal(new Error('timeout')), undefined);
    assert.equal(nodeRefusal(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })), undefined);
    assert.equal(nodeRefusal(undefined), undefined);
    const loop: Record<string, unknown> = { message: 'loop' };
    loop.cause = loop;
    assert.equal(nodeRefusal(loop), undefined);
  });
});
