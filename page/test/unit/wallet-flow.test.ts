// The page's wallet adapter (MetaMask as Passport's EvmWallet) with Passport's evm_k256 checks, and the page's own
// pure helpers: what is refused before any proof, the shielded-address parser, and the coin arithmetic.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as ledger from '@midnightntwrk/ledger-v9';
import { MidnightBech32m, ShieldedAddress, ShieldedCoinPublicKey, ShieldedEncryptionPublicKey } from '@midnightntwrk/wallet-sdk-address-format';

import {
  EvmK256Device,
  appendInboxWithEvmK256,
  enrolEvmBlind,
  withdrawShieldedWithEvmK256,
  type EvmK256CustodySurface,
} from '../../vendor/passport/src/wallet/signer-evm-k256.js';
import { contractCoinCommitment, contractCoinNullifier } from '../../src/chain.ts';
import { InjectedWallet, WalletRejected } from '../../src/eip1193.ts';
import { PageError, parseShieldedAddress } from '../../src/passport.ts';
import { encKeyPairFromSignature } from '../../src/privacy-keys.ts';
import { StubWallet } from '../evm-stub.ts';
import { hex } from './upstream.ts';

const NETWORK = 'preprod';
const ACCOUNT = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i);
const COLOR = Uint8Array.from({ length: 32 }, (_, i) => 0x10 + i);
const SITE = { decimals: 0, symbol: 'S101112' };

async function enrolled(stub: StubWallet) {
  const wallet = new InjectedWallet(stub, (await stub.request({ method: 'eth_requestAccounts' }) as string[])[0]!);
  const e = await enrolEvmBlind(wallet, NETWORK, 0);
  return { wallet, e, device: new EvmK256Device(e.pk, e.blind, NETWORK, 0n, wallet) };
}

/** A custody surface over a ledger that holds `device`'s entry at counter 0; it records the calls that would prove. */
function surface(device: EvmK256Device) {
  const proved: string[] = [];
  const s: EvmK256CustodySurface = {
    addressBytes: ACCOUNT,
    ledgerState: async () => ({
      auth_nonce: 0n,
      device_epoch: 0n,
      devices: { member: (entry: Uint8Array) => hex(entry) === hex(device.entryAt(ACCOUNT, 0n, 0n)) },
    }),
    heldCoin: async (color) => ({ nonce: new Uint8Array(32).fill(7), color, value: 10n, mt_index: 5n }),
    rotateEncKeyWithAuth: async () => ({ txId: 'x' }),
    appendInboxWithAuth: async () => {
      proved.push('append_inbox');
      return { txId: 'append' };
    },
    withdrawUnshieldedWithAuth: async () => ({ txId: 'x' }),
    withdrawShieldedToContractWithAuth: async () => ({ txId: 'x', sent: null, change: null }),
    withdrawShieldedWithAuth: async () => {
      proved.push('withdraw');
      return { txId: 'withdraw', change: null };
    },
  };
  return { s, proved };
}

test('a hedged wallet is refused at enrolment: two personal_sign, different signatures', async () => {
  const stub = StubWallet.random('hedged');
  await assert.rejects(enrolled(stub), /not deterministic/);
  assert.equal(stub.count('personal_sign'), 2);
  assert.equal(stub.count('eth_signTypedData_v4'), 0);
});

test('a deterministic wallet enrols; the blind and the X25519 key pair come out the same twice', async () => {
  const stub = StubWallet.random();
  const a = await enrolled(stub);
  const b = await enrolled(stub);
  assert.equal(hex(a.e.blind), hex(b.e.blind));
  assert.equal(hex(encKeyPairFromSignature(a.e.canonical).publicKey), hex(encKeyPairFromSignature(b.e.canonical).publicKey));
  assert.notEqual(hex(encKeyPairFromSignature(a.e.canonical).secretKey), hex(a.e.blind));
  assert.equal(a.device.checksumAddress.toLowerCase(), stub.address);
  assert.equal(stub.count('personal_sign'), 4);
});

test('withdraw: a typed-data signature from another address is refused before proving', async () => {
  const stub = StubWallet.random();
  const { device } = await enrolled(stub);
  stub.mode = 'other-signer';
  const { s, proved } = surface(device);
  await assert.rejects(withdrawShieldedWithEvmK256(s, device, new Uint8Array(32).fill(9), COLOR, 2n, SITE), /refused before proving/);
  assert.equal(stub.count('eth_signTypedData_v4'), 1);
  assert.deepEqual(proved, []);
});

test('withdraw: a request rejected in the wallet proves and submits nothing', async () => {
  const stub = StubWallet.random();
  const { device } = await enrolled(stub);
  stub.mode = 'reject-typed';
  const { s, proved } = surface(device);
  await assert.rejects(withdrawShieldedWithEvmK256(s, device, new Uint8Array(32).fill(9), COLOR, 2n, SITE), WalletRejected);
  await assert.rejects(appendInboxWithEvmK256(s, device, new Uint8Array(192)), WalletRejected);
  assert.deepEqual(proved, []);
});

test('withdraw: an approval from the device reaches the call (positive control), naming the coin and the amount', async () => {
  const stub = StubWallet.random();
  const { device } = await enrolled(stub);
  const { s, proved } = surface(device);
  const out = await withdrawShieldedWithEvmK256(s, device, new Uint8Array(32).fill(9), COLOR, 2n, SITE);
  assert.deepEqual(proved, ['withdraw']);
  const shown = JSON.parse(String((stub.calls.find((c) => c.method === 'eth_signTypedData_v4')!.params as unknown[])[1]));
  assert.equal(shown.primaryType, 'WithdrawShielded');
  assert.equal(shown.message.amount, '2');
  assert.match(shown.message.amountLabel, /2 S101112/);
  assert.equal(shown.message.coinValue, '10');
  assert.equal(shown.message.coinMerkleIndex, '5');
  assert.equal(shown.message.change, '8');
  assert.equal(out.txId, 'withdraw');
});

test('parses a shielded address of the network, and refuses another network or another kind', () => {
  const cpk = Buffer.alloc(32, 0xa1);
  const epk = ledger.ZswapSecretKeys.fromSeed(new Uint8Array(32).fill(3)).encryptionPublicKey;
  const address = new ShieldedAddress(new ShieldedCoinPublicKey(cpk), ShieldedEncryptionPublicKey.fromHexString(epk));
  const text = MidnightBech32m.encode('preprod', address).asString();
  assert.match(text, /^mn_shield-addr_preprod1/);
  assert.deepEqual(parseShieldedAddress(text, 'preprod'), { cpkHex: cpk.toString('hex'), epkHex: epk });
  assert.throws(() => parseShieldedAddress(MidnightBech32m.encode('undeployed', address).asString(), 'preprod'), /network "undeployed"/);
  assert.throws(() => parseShieldedAddress('0x1234', 'preprod'), PageError);
  assert.throws(() => parseShieldedAddress(ShieldedCoinPublicKey.codec.encode('preprod', new ShieldedCoinPublicKey(cpk)).asString(), 'preprod'), /not a shielded address/);
});

test('a contract coin: its commitment is the one the ledger inserts, its nullifier does not depend on its Merkle index', () => {
  const address = 'ab'.repeat(32);
  const coin = { nonce: new Uint8Array(32).fill(0x22), color: new Uint8Array(32).fill(0x11), value: 5n };
  const info = { type: '11'.repeat(32), nonce: '22'.repeat(32), value: 5n };
  const output = ledger.ZswapOutput.newContractOwned(info, 0, address);
  const [, inserted] = new ledger.ZswapChainState().tryApply(ledger.ZswapOffer.fromOutput(output, info.type, info.value));
  assert.deepEqual([...inserted.keys()], [contractCoinCommitment(coin, address)]);

  // The same coin spent from index 3 of another tree.
  let state = new ledger.ZswapChainState();
  for (let i = 0; i < 3; i++) {
    const other = { ...info, nonce: String(i).padStart(2, '0').repeat(32) };
    [state] = state.tryApply(ledger.ZswapOffer.fromOutput(ledger.ZswapOutput.newContractOwned(other, 0, address), other.type, other.value));
  }
  [state] = state.tryApply(ledger.ZswapOffer.fromOutput(output, info.type, info.value));
  state = state.postBlockUpdate(new Date(), 3600n);
  const atThree = ledger.ZswapInput.newContractOwned({ ...info, mt_index: 3n }, 0, address, state).nullifier;
  assert.equal(contractCoinNullifier(coin, address), atThree);
  assert.notEqual(contractCoinNullifier({ ...coin, nonce: new Uint8Array(32).fill(0x23) }, address), atThree);
  assert.notEqual(contractCoinNullifier(coin, 'cd'.repeat(32)), atThree);
});
