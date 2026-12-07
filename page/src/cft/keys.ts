// The confidential token account of one MetaMask address: its two secrets from the token-key request, and what follows
// from them.
//
// The page asks MetaMask for one `personal_sign` of the token-key request, checks that the connected address signed
// it, and derives both witness secrets of OpenZeppelin's ConfidentialFungibleToken from the canonical signature
// (r || s with a low s), each under its own tag:
//
//   sk  (wit_ConfidentialTokenSK) = SHA-256(pad32("umbra-evm:cft:account-sk:v1") || r || s)
//   ek  (wit_ConfidentialTokenEK) = SHA-256(pad32("umbra-evm:cft:encryption-ek:v1") || r || s)
//
// The account id is `persistentHash<Vector<1, Bytes<32>>>([sk])` (SHA-256 of sk), public on every token the account
// registers with. The ElGamal scalar `s = secretToScalar(ek)` decrypts the account's amounts: it is the viewing key the
// page gives UmbraDB, and it can neither spend nor register (each needs sk and ek in the circuit).

import { sha256 } from '@noble/hashes/sha2.js';

import { canonicalEvmSignature } from '../../vendor/passport/src/wallet/blind.js';
import { padTag } from '../../vendor/passport/src/wallet/descriptors.js';
import { bytesToHex } from '../../vendor/passport/src/wallet/hex.js';
import { checkEvmK256Signer, personalMessageDigest, type EvmWallet } from '../../vendor/passport/src/wallet/signer-evm-k256.js';
import { publicKeyOf, scalarOf, scalarToBytes } from './crypto.ts';

export const ACCOUNT_SK_TAG = 'umbra-evm:cft:account-sk:v1';
export const ENCRYPTION_EK_TAG = 'umbra-evm:cft:encryption-ek:v1';

export interface CftSecrets {
  /** wit_ConfidentialTokenSK (and wit_MinterSK for a token this account mints). */
  sk: Uint8Array;
  /** wit_ConfidentialTokenEK. */
  ek: Uint8Array;
}

/** The token-key request MetaMask shows. */
export function tokenKeyMessage(networkId: string, evmAddress: string): string {
  return `Midnight confidential token keys\nnetwork: ${networkId}\nwallet: ${evmAddress.toLowerCase()}`;
}

function tagged(tag: string, canonical: Uint8Array): Uint8Array {
  const input = new Uint8Array(96);
  input.set(padTag(tag), 0);
  input.set(canonical, 32);
  return sha256(input);
}

/** Both secrets from the canonical signature (64 bytes, r || s, low s). */
export function secretsFromSignature(canonical: Uint8Array): CftSecrets {
  if (canonical.length !== 64) throw new Error('token keys: a canonical signature is 64 bytes');
  return { sk: tagged(ACCOUNT_SK_TAG, canonical), ek: tagged(ENCRYPTION_EK_TAG, canonical) };
}

/**
 * Asks the wallet for the token-key request and derives the secrets. A signature that does not recover to the
 * connected address is refused before anything is built.
 */
export async function requestSecrets(wallet: EvmWallet, networkId: string): Promise<CftSecrets> {
  const address = await wallet.address();
  const message = new TextEncoder().encode(tokenKeyMessage(networkId, `0x${bytesToHex(address)}`));
  const others = wallet.otherAddresses ? [...(await wallet.otherAddresses())] : [];
  const signature = await wallet.personalSign(message);
  checkEvmK256Signer(address, personalMessageDigest(message), signature, others);
  return secretsFromSignature(canonicalEvmSignature(signature));
}

/** `Utils.computeAccountId(sk)`, 64 lower-case hex. */
export const accountIdOf = (sk: Uint8Array): string => bytesToHex(sha256(sk));

/** The viewing key UmbraDB takes: the ElGamal scalar, 32 bytes little-endian, hex. */
export const viewingKeyOf = (ek: Uint8Array): string => bytesToHex(scalarToBytes(scalarOf(ek)));

/** The encryption key `register` stores for the account: s·G, affine. */
export const encryptionKeyOf = (ek: Uint8Array): { x: bigint; y: bigint } => publicKeyOf(scalarOf(ek));
