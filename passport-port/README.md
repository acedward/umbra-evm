# Passport on Compact 0.36.1

`passport-0.36.patch` moves Passport PR 188 ([midnightntwrk/passport](https://github.com/midnightntwrk/passport) at
`c20d05dc58ba50d862eddefd9f937e7fe394a120`) to the versions cft-client uses: Compact 0.36.1, compact-runtime 0.21.0,
compact-js 3.0.2, midnight-js 5.0.1 and ledger-v9 1.0.2. Midnight Preprod (node 2.1.101) refuses a contract call
built with PR 188's own versions (Compact 0.35.0, midnight-js 5.0.0-rc.2, ledger-v9 1.0.0-rc.5) with
`Custom error: 104`, and accepts one built with these (midnight-relay's `test/preprod/contract-calls.ts`). A Passport account
built from this patch, deployed and activated through the relay, is accepted on Preprod: all 15 transactions
(`page/test/relay/preprod/passport-account.ts`).

## Apply

```sh
mkdir passport-0.36
git -C <a clone of midnightntwrk/passport> archive c20d05dc58ba50d862eddefd9f937e7fe394a120 | tar -x -C passport-0.36
cd passport-0.36
git apply <this folder>/passport-0.36.patch
cd contract
npm ci
compact compile +0.36.1 contracts/account.compact contracts/managed/account
```

The compile needs Compact 0.36.1 (`compact update 0.36.1`). With proving keys, on an 8-core desktop x86-64 host
(Ryzen 7 2700X), it took 77 minutes, at most 9.4 GB of memory, and wrote 19 GB: a prover key, a verifier key and the
ZKIR for each of the 68 circuits. `--skip-zk` skips the keys (7 minutes, at most 4.3 GB of memory). The Passport drivers of the relay tests
(`page/test/relay/passport/`) run against the result with `TEST_PASSPORT_DIR=<passport-0.36>`.

## What changes

- `contract/package.json` and `contract/package-lock.json`: the versions above, and wallet-sdk 2.0.1's packages for
  Passport's own Node wallet. `@midnight-ntwrk/midnight-js-network-id` goes: midnight-js 5.0.1 reads the network id
  from the providers' `config.networkId`. The compile scripts use `+0.36.1` without `--feature-zkir-v3`; 0.36.1 has
  no such flag and emits ZKIR 3 itself.
- `contract/src/wallet/wave-deploy.ts`: the deploy and maintenance transactions take the network id from
  `providers.config.networkId` and go to `submitTx` as `LedgerTransaction.seal('v9', 'Unproven', tx)`; contract
  states arrive as bytes and are decoded with `.deserialize({ v9: ContractState })`; the private state is stored
  with `privateStateProvider.forContract(address)`.
- `contract/src/wallet/account.ts`: the same state decoding and `forContract` scoping.
- No Compact source changes: `account.compact` and its modules compile with 0.36.1 as they are.
