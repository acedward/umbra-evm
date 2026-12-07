// The token-key request: one signature, the signer checked, one account per key and network.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { accountIdOf, requestSecrets, tokenKeyMessage } from '../../src/cft/keys.ts';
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
