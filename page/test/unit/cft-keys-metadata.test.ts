// The token-key request (one signature, the signer checked) and the MIP-0018 payload the page publishes. With
// CFT_CLIENT_DIR set (the cft-client build), the payload is compared with cft-client's own encoder and decoded with
// its own decoder.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

import { accountIdOf, requestSecrets, tokenKeyMessage } from '../../src/cft/keys.ts';
import { EVENT_NAME, PAYLOAD_SIZE, TOKEN_DOMAIN, fieldsProblem, metadataPayload } from '../../src/cft/mip0018.ts';
import { bytesToHex } from '../../vendor/passport/src/wallet/hex.js';
import { SoftwareEvmWallet, type EvmWallet } from '../../vendor/passport/src/wallet/signer-evm-k256.js';

/** A wallet whose signatures come from `signer` while it reports `shown`'s address. */
function wallet(shown: SoftwareEvmWallet, signer = shown, calls: string[] = []): EvmWallet {
  return {
    address: () => shown.address(),
    personalSign: (m: Uint8Array) => {
      calls.push(new TextDecoder().decode(m));
      return signer.personalSign(m);
    },
    signTypedData: () => Promise.reject(new Error('not used')),
  };
}

test('the token-key request: one personal_sign of the readable message; same key, same account; another key, another', async () => {
  const a = SoftwareEvmWallet.generate();
  const calls: string[] = [];
  const one = await requestSecrets(wallet(a, a, calls), 'preprod');
  assert.equal(calls.length, 1);
  assert.equal(calls[0], tokenKeyMessage('preprod', `0x${bytesToHex(a.addressBytes)}`));
  assert.match(calls[0]!, /^Midnight confidential token keys\nnetwork: preprod\nwallet: 0x[0-9a-f]{40}$/);
  const again = await requestSecrets(wallet(new SoftwareEvmWallet(a.sk)), 'preprod');
  assert.equal(accountIdOf(again.sk), accountIdOf(one.sk));
  assert.equal(bytesToHex(again.ek), bytesToHex(one.ek));
  const other = await requestSecrets(wallet(SoftwareEvmWallet.generate()), 'preprod');
  assert.notEqual(accountIdOf(other.sk), accountIdOf(one.sk));
  const otherNetwork = await requestSecrets(wallet(new SoftwareEvmWallet(a.sk)), 'undeployed');
  assert.notEqual(accountIdOf(otherNetwork.sk), accountIdOf(one.sk), 'the network is part of the request');
});

test('a token-key signature from another address is refused', async () => {
  const a = SoftwareEvmWallet.generate();
  await assert.rejects(requestSecrets(wallet(a, SoftwareEvmWallet.generate()), 'preprod'), /refused before proving/);
});

test('the metadata payload: header, three records, zero padding', () => {
  const p = metadataPayload({ name: 'Test Dollar', symbol: 'TUSD', decimals: 2 });
  assert.equal(p.length, PAYLOAD_SIZE);
  assert.deepEqual(p.subarray(0, 32), TOKEN_DOMAIN);
  assert.equal(p[32], 3);
  const text = new TextEncoder();
  const expected = [
    4, ...text.encode('name'), 1, 11, ...text.encode('Test Dollar'),
    6, ...text.encode('symbol'), 1, 4, ...text.encode('TUSD'),
    8, ...text.encode('decimals'), 2, 1, 2,
  ];
  assert.deepEqual([...p.subarray(33, 33 + expected.length)], expected);
  assert.ok(p.subarray(33 + expected.length).every((b) => b === 0));
  assert.match(fieldsProblem({ name: '', symbol: 'TT', decimals: 0 }) ?? '', /name/);
  assert.match(fieldsProblem({ name: 'Token', symbol: 'T', decimals: 0 }) ?? '', /symbol/);
  assert.match(fieldsProblem({ name: 'Token', symbol: 'TWELVECHARSX', decimals: 0 }) ?? '', /symbol/);
  assert.match(fieldsProblem({ name: 'Token', symbol: 'TT', decimals: 19 }) ?? '', /Decimals/);
  assert.throws(() => metadataPayload({ name: '𝄞'.repeat(64), symbol: 'TT', decimals: 0 }), /255 bytes|do not fit/);
});

const CFT_CLIENT = process.env.CFT_CLIENT_DIR?.trim();
const oracle = CFT_CLIENT && existsSync(join(CFT_CLIENT, 'src', 'mip0018.ts')) ? CFT_CLIENT : undefined;

test('cft-client\'s own encoder gives the same bytes, and its decoder reads the fields back', { skip: !oracle && 'set CFT_CLIENT_DIR to the cft-client build' }, async () => {
  const m = await import(pathToFileURL(join(oracle!, 'src', 'mip0018.ts')).href);
  for (const f of [
    { name: 'Test Dollar', symbol: 'TUSD', decimals: 2 },
    { name: 'Umbra test token ✓', symbol: 'UMBT', decimals: 0 },
    { name: 'x'.repeat(64), symbol: 'ABCDEFGHIJK', decimals: 18 },
  ]) {
    const mine = metadataPayload(f);
    const theirs = m.encodePayload(m.TOKEN_DOMAIN, m.KIND.contractToken, m.commonFieldRecords(f.name, f.symbol, f.decimals));
    assert.equal(bytesToHex(mine), bytesToHex(theirs));
    assert.deepEqual([...EVENT_NAME], [...m.EVENT_NAME]);
    // As an indexer may serve it: trailing zero bytes dropped.
    let end = mine.length;
    while (end > 0 && mine[end - 1] === 0) end--;
    const decoded = m.classifyEvent('Misc', EVENT_NAME, mine.subarray(0, end));
    assert.equal(decoded.result, 'accept');
    const fields = m.commonFields([decoded]);
    assert.deepEqual([fields.name, fields.symbol, fields.decimals, fields.unusable], [f.name, f.symbol, BigInt(f.decimals), []]);
  }
});
