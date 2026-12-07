# UmbraCft

`contract/UmbraCft.compact` is a confidential fungible token: OpenZeppelin's `ConfidentialFungibleToken`
(`@openzeppelin/compact-contracts` 0.4.0-alpha.5, MIT) with an open mint and MIP-0018 token metadata.

| Circuit | Who may call it | What it does |
|---|---|---|
| `register()` | anyone, once per account | records the caller's encryption key; spendable and pending balances start at zero |
| `mint(account, value)` | anyone | credits `value` to the pending balance of the registered `account` |
| `sweep()` | the account | moves its pending balance into its spendable balance |
| `transfer(to, value)` | the account | debits its spendable balance and credits the pending balance of the registered `to` |
| `clearMemos(expectedEpoch)` | the account | deletes its credit memos |
| `publishMetadata(payload)` | the metadata authority | emits one MIP-0018 token-metadata event with the 256-byte `payload` |

The constructor takes the name, the symbol, the decimals and the metadata authority's account id
(`persistentHash` of its account secret, as `ConfidentialFungibleToken` computes account ids). The witnesses are
OpenZeppelin's four (`wit_ConfidentialTokenSK`, `wit_ConfidentialTokenEK`, `wit_PlaintextBalance`,
`wit_RandomnessSeed`) and `wit_MetadataAuthoritySK`, the caller's account secret for `publishMetadata`.

The MIP-0018 payload of an UmbraCft token has kind 3 (a contract's own token) and the domain
`pad(32, "umbra-cft:token")`; the payload's records are the name, the symbol and the decimals.

`contract/vendor/Mip0018.compact` is the MIP-0018 module of
[midnight-experiments/mip-0018](https://github.com/midnight-experiments/mip-0018) (Apache-2.0; licence and notice
beside it).

## Build

Compact 0.36.1 and Node 24:

```sh
npm ci
npm run compile     # compact compile +0.36.1 contract/UmbraCft.compact contract/managed
```

The output in `contract/managed/` (contract code, ZKIR, prover and verifier keys) is about 365 MB and is not kept in
the repository.

## On Preprod

Two UmbraCft tokens are deployed on Midnight Preprod, each with its MIP-0018 metadata published once. The page lists
them as the network's standard tokens.

| Name and symbol | Decimals | Contract address |
|---|---|---|
| UmbraCFT-A | 6 | `4537472bb5a76245a672aa7753bc8deab56903b380a4d9e7f7413e5af4636b5b` |
| UmbraCFT-B | 18 | `3a925d38607453d573553367c73ad747a164ee56f9077faf25c40ea550428066` |

Both have the metadata authority `a1f95b89e63eb790217e1b0f553c11261eb9af12d5cee505c20e85ad4f14ba6e`.
