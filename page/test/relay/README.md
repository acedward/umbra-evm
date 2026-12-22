# Passport and CftToken through a relay

These suites check that this project's contract transactions land through a running
[midnight-relay](https://github.com/midnight-experiments/midnight-relay). The client has no wallet: the relay balances
each transaction with DUST and submits it, through the page's own client (`page/src/relay-provider.ts`).

- `passport-account.test.ts`: deploys a Passport account (14 deploy transactions and the activation) and checks that
  every transaction is accepted and that the account holds its device. It needs Passport built with
  `passport-port/` in `TEST_PASSPORT_DIR`.
- `cft-token.test.ts`: deploys a CftToken from cft-client and calls `register`. Both must be accepted, each included
  transaction must be the one the relay balanced, and the fee paid must be at most what its DUST spends declare. It
  needs cft-client's build in `TEST_CFT_CLIENT_DIR`.
- `preprod/passport-account.ts`: one Passport account on Preprod through a running relay, with a check of the relay's
  DUST. It is not part of any npm script, because it spends Preprod DUST. Its header lists its settings.

The relay's own behaviour (the routes, the fee policy, refusals, a browser's requests) is tested in midnight-relay.

## Run

Each suite skips itself without `TEST_RELAY_URL`, or without the build it needs.

1. Start a local network: midnight-relay's `test/localnet/README.md` starts a node, an indexer, the relay's proof
   server and a user's proof server.
2. Start a relay on it from a midnight-relay checkout, with the network's genesis-funded wallet as its wallet:
   `RELAY_MNEMONIC=0000000000000000000000000000000000000000000000000000000000000001`, `RELAY_NETWORK_ID=undeployed`,
   and the network's node, indexer and relay proof server (midnight-relay's `README.md`, "Configuration"). Wait until
   its `GET /status` shows `"synced":true`.
3. From `page/`:

   ```sh
   TEST_RELAY_URL=http://127.0.0.1:<relay port> \
   TEST_INDEXER_HTTP=http://127.0.0.1:<indexer port>/api/v4/graphql \
   TEST_INDEXER_WS=ws://127.0.0.1:<indexer port>/api/v4/graphql/ws \
   TEST_USER_PROOF_SERVER=http://127.0.0.1:<user proof server port> \
   TEST_PASSPORT_DIR=<passport build> TEST_CFT_CLIENT_DIR=<cft-client build> \
   npm run test:relay
   ```

Optional settings: `TEST_RELAY_TOKEN_FILE`, a file holding the relay's bearer token when it requires one;
`TEST_NETWORK_ID` (default `undeployed`); `TEST_WORK_DIR`, where the bundles, logs and `results.json` go (default a
folder in the system's temporary directory).
