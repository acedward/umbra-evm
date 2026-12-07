// Relay tests that need no chain: the configuration rules (loopback only, secrets, origins), the log redaction, the
// decoding of the DUST roots the indexer reports, the fee policy and its settings, the refusal for the fee and the
// fallback, and the node's answer to a refused transaction.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { ScaleBigInt } from '@midnightntwrk/wallet-sdk-address-format';
import { generateMnemonic, mnemonicToSeedSync } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english.js';

import { ConfigError, loadConfig, loopbackHost, parseEnvFile, parseOrigin, seedFromSecret } from '../src/config.ts';
import {
  declaredFee,
  declaresEnough,
  DEFAULT_FEE_POLICY,
  feeSteps,
  isFeeRefusal,
  MAX_FEE_RETRIES,
  OVERSPEND_CUSTOM_ERROR,
  policyStatus,
  retriesAfter,
  SPECK_PER_DUST,
  SubmissionRefused,
  submitWithFeeFallback,
} from '../src/fee-policy.ts';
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

describe('the relay listens on loopback only', () => {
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

describe('the relay mnemonic', () => {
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

describe('the fee policy: max(floor, m × estimate)', () => {
  const D = SPECK_PER_DUST;
  const P = DEFAULT_FEE_POLICY;

  it('declares the 20 DUST floor for an estimate whose 1.8 times is below it, and 1.8 times the estimate above it', () => {
    assert.equal(P.floorSpecks, 20n * D);
    assert.equal(declaredFee(P, 0n, 1_800), 20n * D);
    // A Passport deploy wave on Preprod: 8.60381 DUST → 1.8 × = 15.486858, below the floor.
    assert.equal(declaredFee(P, 8_603_810_000_000_000n, 1_800), 20n * D);
    assert.equal(declaredFee(P, 11_111_111_111_111_111n, 1_800), 20n * D);
    // 1.8 × 11.111111111111112 DUST = 20.0000000000000016 DUST: above the floor, rounded up to the speck.
    assert.equal(declaredFee(P, 11_111_111_111_111_112n, 1_800), 20_000_000_000_000_002n);
    assert.equal(declaredFee(P, 100n * D, 1_800), 180n * D);
    assert.equal(declaredFee(P, 100n * D, 10_000), 1_000n * D);
  });
  it('rounds m × estimate up to the next speck, and takes a floor of 0', () => {
    const zero = { ...P, floorSpecks: 0n };
    assert.equal(declaredFee(zero, 1n, 1_800), 2n);
    assert.equal(declaredFee(zero, 10n, 1_800), 18n);
    assert.equal(declaredFee(zero, 1_000n, 500), 500n);
    assert.equal(declaredFee(zero, 999n, 500), 500n);
  });
  it("keeps a balance that declares at least the policy's fee for its own fee, and balances again one that declares less", () => {
    // A localnet deploy: estimated at one fee, balanced at the other (the DUST spend built for 20 DUST differs).
    const low = 561_257_874_480_860n;
    const high = 561_267_596_845_259n;
    const overLow = declaredFee(P, low, 1_800) - low; // the overhead set from the lower estimate
    assert.equal(declaresEnough(P, high + overLow, high, 1_800), true); // 20.0000097 DUST for the higher fee: kept
    const overHigh = declaredFee(P, high, 1_800) - high;
    assert.equal(declaresEnough(P, low + overHigh, low, 1_800), false); // 19.9999903 DUST, under the floor: again
    // Where m × fee is above the floor, a fee that rose leaves the declared fee short, and one that fell does not.
    const est = 20n * SPECK_PER_DUST;
    const over = declaredFee(P, est, 1_800) - est;
    assert.equal(declaresEnough(P, est + 10n ** 10n + over, est + 10n ** 10n, 1_800), false);
    assert.equal(declaresEnough(P, est - 10n ** 10n + over, est - 10n ** 10n, 1_800), true);
  });
  it('steps 1.8 → 3.6 → 7.2 → 10 by default: three retries, the last capped at 10', () => {
    assert.deepEqual(feeSteps(P), [1_800, 3_600, 7_200, 10_000]);
    assert.deepEqual(retriesAfter(P, 1_800), [3_600, 7_200, 10_000]);
    assert.deepEqual(retriesAfter(P, 7_200), [10_000]);
    assert.deepEqual(retriesAfter(P, 10_000), []);
    assert.deepEqual(policyStatus(P), { floorDust: '20', floorSpecks: '20000000000000000', multiplier: 1.8, multiplierCap: 10, steps: [1.8, 3.6, 7.2, 10] });
  });
  it('never takes more than three retries, and none from the cap', () => {
    assert.deepEqual(feeSteps({ ...P, startMilli: 500 }), [500, 1_000, 2_000, 4_000]);
    assert.deepEqual(feeSteps({ ...P, startMilli: 100 }), [100, 200, 400, 800]);
    assert.deepEqual(feeSteps({ ...P, startMilli: 1_800, capMilli: 5_000 }), [1_800, 3_600, 5_000]);
    assert.deepEqual(feeSteps({ ...P, startMilli: 10_000 }), [10_000]);
    assert.equal(MAX_FEE_RETRIES, 3);
    for (let start = 1; start <= 10_000; start += 37) assert.ok(feeSteps({ ...P, startMilli: start }).length <= 4);
  });
  it('reads the three settings, and takes the defaults when they are unset', () => {
    assert.deepEqual(loadConfig(BASE).feePolicy, P);
    assert.deepEqual(
      loadConfig({ ...BASE, RELAY_FEE_FLOOR_DUST: '0', RELAY_FEE_MULTIPLIER: '0.5', RELAY_FEE_MULTIPLIER_CAP: '4' }).feePolicy,
      { floorSpecks: 0n, startMilli: 500, capMilli: 4_000 },
    );
    assert.equal(loadConfig({ ...BASE, RELAY_FEE_FLOOR_DUST: '0.000000000000001' }).feePolicy.floorSpecks, 1n);
    assert.equal(loadConfig({ ...BASE, RELAY_FEE_FLOOR_DUST: '12.5' }).feePolicy.floorSpecks, 12_500_000_000_000_000n);
    assert.equal(loadConfig({ ...BASE, RELAY_FEE_MULTIPLIER: '10' }).feePolicy.startMilli, 10_000);
  });
  const refused: [string, Record<string, string>, RegExp][] = [
    ['a negative floor', { RELAY_FEE_FLOOR_DUST: '-1' }, /^RELAY_FEE_FLOOR_DUST must be a number of DUST of 0 or more/],
    ['a floor that is not a number', { RELAY_FEE_FLOOR_DUST: '20 DUST' }, /^RELAY_FEE_FLOOR_DUST /],
    ['a floor below a speck', { RELAY_FEE_FLOOR_DUST: '0.0000000000000001' }, /^RELAY_FEE_FLOOR_DUST .*at most 15 decimals/],
    ['a start above the cap', { RELAY_FEE_MULTIPLIER: '5', RELAY_FEE_MULTIPLIER_CAP: '4' }, /^RELAY_FEE_MULTIPLIER \(5\) must not be above RELAY_FEE_MULTIPLIER_CAP \(4\)/],
    ['a start above the default cap', { RELAY_FEE_MULTIPLIER: '11' }, /^RELAY_FEE_MULTIPLIER \(11\) must not be above RELAY_FEE_MULTIPLIER_CAP \(10\)/],
    ['a start of 0', { RELAY_FEE_MULTIPLIER: '0' }, /^RELAY_FEE_MULTIPLIER must be above 0/],
    ['a negative start', { RELAY_FEE_MULTIPLIER: '-1.8' }, /^RELAY_FEE_MULTIPLIER must be a multiplier/],
    ['a cap above 10', { RELAY_FEE_MULTIPLIER_CAP: '10.001' }, /^RELAY_FEE_MULTIPLIER_CAP must be above 0 and at most 10/],
    ['a cap of 100', { RELAY_FEE_MULTIPLIER_CAP: '100' }, /^RELAY_FEE_MULTIPLIER_CAP must be above 0 and at most 10/],
    ['a cap of 0', { RELAY_FEE_MULTIPLIER_CAP: '0' }, /^RELAY_FEE_MULTIPLIER_CAP must be above 0 and at most 10/],
    ['a multiplier with four decimals', { RELAY_FEE_MULTIPLIER: '1.8001' }, /^RELAY_FEE_MULTIPLIER must be a multiplier.*at most 3 decimals/],
  ];
  for (const [what, settings, message] of refused) {
    it(`refuses ${what}, naming the setting`, () => {
      assert.throws(() => loadConfig({ ...BASE, ...settings }), (e: unknown) => e instanceof ConfigError && message.test(e.message));
    });
  }
  for (const [what, settings, message] of [refused[0]!, refused[3]!, refused[7]!]) {
    it(`the service exits with code 2 before reading the chain for ${what}`, async () => {
      const { code, raw } = await runRelayToExit({ PATH: process.env.PATH ?? '', ...BASE, ...settings });
      assert.equal(code, 2);
      const line = JSON.parse(raw.at(-1)!);
      assert.equal(line.msg, 'configuration refused');
      assert.match(line.error, message);
    });
  }
});

describe('a refusal for the fee, and the fallback', () => {
  const dust = { tag: 'dust' };
  const night = { tag: 'unshielded', raw: '00' };
  /** A refused transaction as far as the classification reads it: its segments and imbalances. */
  const tx = (imbalances: Record<number, [{ tag: string }, bigint][]>) => ({
    intents: new Map(Object.keys(imbalances).filter((k) => k !== '0').map((k) => [Number(k), {}])),
    imbalances: (segment: number) => {
      const entries = imbalances[segment];
      if (!entries) throw new Error(`segment ${segment} is not valid`);
      return new Map(entries);
    },
  });
  const onlyDust = tx({ 0: [], 1: [], 2: [[dust, 5n]] });
  const pool = (custom: number) => ({ code: 1010, message: `1010: Invalid Transaction: Custom error: ${custom}`, data: `Custom error: ${custom}` });

  it("is the pool's 1010 with custom error 138 when no token other than DUST is overspent", () => {
    assert.equal(OVERSPEND_CUSTOM_ERROR, 138);
    assert.equal(isFeeRefusal(pool(138), onlyDust), true);
    assert.equal(isFeeRefusal({ code: 1010, message: '1010: Invalid Transaction: Custom error: 138' }, onlyDust), true);
    assert.equal(isFeeRefusal(pool(138), tx({ 0: [[night, 3n]], 1: [[dust, -1n]] })), true);
  });
  it('is not any other refusal: another code, another custom error, the status stream, an overspent token', () => {
    for (const custom of [104, 170, 228, 1380, 13, 183, 194]) assert.equal(isFeeRefusal(pool(custom), onlyDust), false, `custom error ${custom}`);
    assert.equal(isFeeRefusal({ code: 1012, message: '1012: Transaction is temporarily banned' }, onlyDust), false);
    assert.equal(isFeeRefusal({ code: 1014, message: '1014: Priority is too low: Custom error: 138' }, onlyDust), false);
    assert.equal(isFeeRefusal({ message: 'Transaction is invalid and was rejected by the node' }, onlyDust), false);
    assert.equal(isFeeRefusal(undefined, onlyDust), false);
    assert.equal(isFeeRefusal(pool(138), tx({ 0: [[night, -1n]], 1: [[dust, 5n]] })), false, 'NIGHT overspent in the guaranteed segment');
    assert.equal(isFeeRefusal(pool(138), tx({ 0: [], 1: [[{ tag: 'shielded', raw: '01' } as { tag: string }, -7n]] })), false);
    const unreadable = { intents: new Map([[1, {}]]), imbalances: () => { throw new Error('bad segment'); } };
    assert.equal(isFeeRefusal(pool(138), unreadable), false, 'imbalances that cannot be read');
  });

  /** A node stand-in: refuses each transaction whose declared fee is below `fee` with 1010 / 138, or with `other`. */
  function node(fee: bigint, other?: { code: number; message: string }) {
    const submitted: { declared: bigint }[] = [];
    return {
      submitted,
      submit: async (t: { declared: bigint }) => {
        submitted.push(t);
        if (other) throw Object.assign(new Error(other.message), other);
        if (t.declared < fee) throw Object.assign(new Error('refused'), pool(138));
        return `id-${t.declared}`;
      },
    };
  }
  const classify = (e: unknown) => isFeeRefusal(e as { code?: number; message: string; data?: string }, onlyDust);

  it('balances again with m doubled after each refusal for the fee, until the node accepts', async () => {
    const estimate = 100n;
    const n = node(500n);
    const rebalanced: number[] = [];
    const seen: number[] = [];
    const r = await submitWithFeeFallback({
      first: { declared: declaredFee({ ...DEFAULT_FEE_POLICY, floorSpecks: 0n }, estimate, 1_800) },
      retries: retriesAfter(DEFAULT_FEE_POLICY, 1_800),
      submit: n.submit,
      isFeeRefusal: classify,
      rebalance: async (milli) => {
        rebalanced.push(milli);
        return { declared: declaredFee({ ...DEFAULT_FEE_POLICY, floorSpecks: 0n }, estimate, milli) };
      },
      onFeeRefusal: (_t, _e, left) => seen.push(left),
    });
    assert.deepEqual(rebalanced, [3_600, 7_200]);
    assert.deepEqual(n.submitted.map((t) => t.declared), [180n, 360n, 720n]);
    assert.equal(r.txId, 'id-720');
    assert.deepEqual(r.accepted, { declared: 720n });
    assert.equal(r.refusedForFee.length, 2);
    assert.deepEqual(seen, [3, 2]);
  });
  it('stops after three retries, with the last refusal and all four refused submissions', async () => {
    const n = node(10_000n);
    const rebalanced: number[] = [];
    await assert.rejects(
      submitWithFeeFallback({
        first: { declared: 180n },
        retries: retriesAfter(DEFAULT_FEE_POLICY, 1_800),
        submit: n.submit,
        isFeeRefusal: classify,
        rebalance: async (milli) => {
          rebalanced.push(milli);
          return { declared: BigInt(milli / 10) };
        },
      }),
      (e: unknown) => e instanceof SubmissionRefused && e.refusedForFee.length === 4 && (e.refusal as { code: number }).code === 1010,
    );
    assert.deepEqual(rebalanced, [3_600, 7_200, 10_000]);
    assert.equal(n.submitted.length, 4);
  });
  it('answers any other refusal at once: no second balance, no second submission', async () => {
    for (const other of [
      { code: 1010, message: '1010: Invalid Transaction: Custom error: 228', data: 'Custom error: 228' },
      { code: 1010, message: '1010: Invalid Transaction: Custom error: 104', data: 'Custom error: 104' },
      { code: 1012, message: '1012: Transaction is temporarily banned' },
    ]) {
      const n = node(0n, other);
      let rebalanced = 0;
      await assert.rejects(
        submitWithFeeFallback({
          first: { declared: 180n },
          retries: retriesAfter(DEFAULT_FEE_POLICY, 1_800),
          submit: n.submit,
          isFeeRefusal: classify,
          rebalance: async () => {
            rebalanced++;
            return { declared: 0n };
          },
        }),
        (e: unknown) => e instanceof SubmissionRefused && e.refusedForFee.length === 0 && (e.refusal as { message: string }).message === other.message,
      );
      assert.equal(rebalanced, 0, other.message);
      assert.equal(n.submitted.length, 1, other.message);
    }
  });
  it('does not retry a transaction it has no input for (no retries left)', async () => {
    const n = node(500n);
    await assert.rejects(
      submitWithFeeFallback({ first: { declared: 180n }, retries: [], submit: n.submit, isFeeRefusal: classify, rebalance: async () => assert.fail('no balance') }),
      (e: unknown) => e instanceof SubmissionRefused && e.refusedForFee.length === 1,
    );
    assert.equal(n.submitted.length, 1);
  });
  it('ends with the failure of a new balance (for example not enough DUST)', async () => {
    const n = node(500n);
    await assert.rejects(
      submitWithFeeFallback({
        first: { declared: 180n },
        retries: [3_600],
        submit: n.submit,
        isFeeRefusal: classify,
        rebalance: async () => {
          throw new Error('the relay wallet has not enough DUST for the fee');
        },
      }),
      /not enough DUST/,
    );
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
