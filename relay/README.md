# Relay

The relay pays the network fee for transactions that a page builds and proves without a wallet. The page sends a
proved, unbalanced transaction. The relay adds the DUST spend from its own wallet, proves that spend with its own
proof server, signs, and submits the transaction. It never adds NIGHT or tokens, and it never proves the page's
circuits: the user's proof server does that.

It runs on wallet-sdk 2.0.1's packages: wallet-sdk-facade 5.0.1, dust-wallet 5.1.0 and ledger-v9 1.0.2. Its tests'
clients are on the same line: midnight-js 5.0.1, compact-runtime 0.21.0 and contracts compiled with Compact 0.36.1
(the counter fixture, cft-client's CftToken, and Passport built from `passport-port/`). Proof server 9.0.2 proves both
the relay's DUST spends and the clients' circuits.

## Routes

All bodies are JSON. A transaction is hex-encoded bytes.

| Route | Request | Answer |
|---|---|---|
| `POST /balance` | `{ "tx": <proved, unbound transaction>, "ttl"?: <ISO time> }` | `{ "tx": <finalized transaction>, "txHash", "identifiers", "estimatedFeeSpecks", "ttl" }` |
| `POST /submit` | `{ "tx": <finalized transaction> }` | `{ "txId" }` |
| `POST /relay` | as `/balance` | `{ "txId", "txHash", "identifiers", "estimatedFeeSpecks", "ttl", "balanceMs", "totalMs" }` |
| `GET /status` | none | Sync state and each wallet's sync position (`progress`), addresses, NIGHT, DUST and shielded balances, coin counts, relay counters, the fee margin and indexer request counts. It never returns keys. |

- `/balance`, `/submit` and `/relay` take one transaction at a time, in arrival order. `/submit` and `/relay` answer
  after the node includes the transaction, which takes 15 to 20 seconds on a 6-second-block network.
- After the relay submits a transaction, the next balancing waits until the indexer has a later block and the
  wallet's DUST roots equal that block's (at most 20 seconds). The wallet SDK proves a DUST spend with the wallet's
  current DUST trees but dates it with the indexer's latest block. Balanced while the relay's own previous
  transaction is the newest block, a spend can be refused by the node as an invalid DUST spend proof (custom
  error 170). The TTL counts from after this wait.
- The DUST spend expires at `ttl`. The relay uses the caller's `ttl` if it is 15 seconds to `RELAY_TX_TTL_MS` ahead.
  Otherwise it uses `RELAY_TX_TTL_MS`. A balanced transaction must be submitted before then. If the transaction is not
  submitted through the relay, the relay releases its DUST 30 seconds after the TTL. When the node refuses a
  submitted transaction, the wallet gives its DUST back if the refusal proves that no block holds it; otherwise the
  DUST stays booked until the wallet's sync or the TTL settles it.
- The relay answers with these error codes:
  - `400`: the bytes are not a proved, unbound (or for `/submit`, finalized) ledger-9 transaction. Nothing is spent.
  - `401`: the bearer token is missing or wrong.
  - `403`: the `Origin` is not in `RELAY_CORS_ORIGINS`.
  - `415`: the POST body is not `application/json`.
  - `422`: the wallet cannot balance the transaction.
  - `502`: the node refused the transaction. When the node said why, the answer's `node` field holds its answer: the
    JSON-RPC error's `code` (1010 for an invalid transaction), `message` and `data` (for example
    `Custom error: 104`), or `kind` and `message` for a refusal on the transaction's status stream. `error` repeats
    the code and message.
  - `503`: the wallet is not synced, or its DUST is still pending. The answer includes `Retry-After`.

`page/src/relay-provider.ts` implements midnight-js's `walletProvider.balanceTx` and `midnightProvider.submitTx`
with these routes.

## Configuration

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `RELAY_MNEMONIC` | — | The wallet: a BIP-39 English mnemonic (seed = `mnemonicToSeedSync(words, '')`) or a 32- or 64-byte hex seed |
| `RELAY_MNEMONIC_FILE` | — | A file that holds the mnemonic, used instead of `RELAY_MNEMONIC` |
| `RELAY_SECRETS_ENV_FILE` | — | An env file (`KEY=VALUE` lines) to read secrets from, so the file is never copied |
| `RELAY_MNEMONIC_VAR` | — | The name of the mnemonic in `RELAY_SECRETS_ENV_FILE` |
| `RELAY_INDEXER_HTTP`, `RELAY_INDEXER_WS` | — | Indexer GraphQL URLs, without a key (required) |
| `RELAY_BLOCKFROST_PROJECT_ID` | none | The relay's own Blockfrost project id, from the environment or else from `RELAY_SECRETS_ENV_FILE` under the same name. The relay adds it to both indexer URLs as `?project_id=<id>`, and refuses an indexer URL that already carries a `project_id`. A local indexer needs none. |
| `RELAY_NODE` | — | Node WebSocket URL (required) |
| `RELAY_PROOF_SERVER` | — | The relay's own proof server, which proves only the DUST spend (required) |
| `RELAY_NETWORK_ID` | — | `undeployed`, `preprod`, … (required) |
| `RELAY_STATE_DIR` | — | Where the synced wallet state is saved (required) |
| `RELAY_HOST` | `127.0.0.1` | `127.0.0.1`, `localhost` or `::1`. The relay does not start on any other address. |
| `RELAY_PORT` | `0` (any free port) | The port. The relay logs the port it listens on. |
| `RELAY_TOKEN`, `RELAY_TOKEN_FILE` | none | A bearer token, at least 16 characters. When a token is set, every route requires it. |
| `RELAY_CORS_ORIGINS` | none | Comma-separated page origins that may call the relay from a browser, for example `http://localhost:5173` |
| `RELAY_TX_TTL_MS` | `60000` | The longest TTL of a DUST spend |
| `RELAY_DUST_WAIT_MS` | `30000` | How long a request waits for pending DUST before it gets 503 |
| `RELAY_FEE_BLOCKS_MARGIN` | from the ledger | A fixed fee margin in blocks, from 0 to 20. The relay refuses a larger value. |
| `RELAY_MAX_BODY_BYTES` | `8388608` | The largest request body |
| `RELAY_SAVE_INTERVAL_MS` | `60000` | How often the wallet state is saved |

A DUST spend declares the transaction's fee at the price after `n` blocks of the largest price rise the ledger allows
per block (the facade's `feeBlocksMargin`), and it pays all that it declares. At start-up the relay reads that rise
from the ledger parameters of the indexer's latest block and takes the most blocks that keep the declared fee within
1.8 times the current fee, at most 20: on Preprod, where the price can rise about 4.6 % a block, 13 blocks, about
1.79 times the fee. `RELAY_FEE_BLOCKS_MARGIN` fixes `n` instead. If the relay cannot read the rise, it logs why and
exits with code 3; a configuration it refuses exits with code 2. `/status` reports the margin in use (`feeMargin`:
`blocks`, `factor`, `maxPriceAdjustment` and `source`).

Until the wallet is synced, the relay logs each wallet's sync position once a minute (`sync progress`). A first sync
on a public network streams every shielded and DUST ledger event from the network's start, which can take hours. The
relay writes its state file once the wallet is synced, then every `RELAY_SAVE_INTERVAL_MS` and when it stops, so a
relay stopped during its first sync starts that sync again. The wallet SDK retries a failed indexer subscription, but
it does not notice a connection that stops answering until TCP gives up (15 minutes or more with Linux's defaults). On
a host whose IPv6 addresses change while the relay runs, start Node with `--dns-result-order=ipv4first`.

The logs are JSON lines on stdout. They never contain the mnemonic, a key, the token, the project id or an indexer
URL. An endpoint is logged by its scheme, host and port only. `/status` counts the indexer requests (HTTP requests,
WebSocket connections and messages), whatever the URLs' query. `RELAY_STATE_DIR/wallet-state.json` (mode 600) holds the three wallets'
synced state and no key material. On restart, the relay resumes from that file.

## Run

Node 24 or later runs the TypeScript sources directly.

```sh
npm ci
RELAY_MNEMONIC_FILE=… RELAY_NETWORK_ID=… RELAY_NODE=… RELAY_INDEXER_HTTP=… RELAY_INDEXER_WS=… \
RELAY_PROOF_SERVER=… RELAY_STATE_DIR=… RELAY_PORT=… RELAY_CORS_ORIGINS=… npm start
```

## Tests

`npm test` runs every `test/*.test.ts`, one file at a time, because the localnet suites share the genesis wallet.

- `test/offline.test.ts` needs no network. It covers loopback-only binding, the mnemonic forms, the env file,
  redaction, origins, the fee margin and the node's refusal in a 502 answer.
- The other suites need the localnet in `test/localnet/` (see its README) with its two proof servers, the relay's and
  the user's. Give them the ports through `AA00083_RUN_ENV=<path to run.env>`. Inside a container on the compose
  network, use `TEST_NODE_URL`, `TEST_INDEXER_HTTP`, `TEST_INDEXER_WS`, `TEST_RELAY_PROOF_SERVER` and
  `TEST_USER_PROOF_SERVER`. Without a localnet, these suites are skipped.
  - `relay.test.ts`: the four relay scenarios (accepted, refused bytes, two at once, the token), `/status`, CORS,
    the state on disk, an unsynced wallet, the node's refusal in a 502 answer, and the logs. It deploys and calls a
    counter (`test/fixtures/counter.compact`, compiled with Compact 0.36.1 into `TEST_FIXTURES_DIR`).
  - `passport-account.test.ts`: deploys a Passport account (15 transactions) through the relay, with the user's
    proof server. It needs Passport built from `passport-port/` in `TEST_PASSPORT_DIR`.
  - `proof-server-browser.test.ts`: a page at `http://localhost:<port>` in headless Chromium sends midnight-js's
    proof requests to the user's proof server. It needs `TEST_CHROMIUM` or Playwright's cached headless shell. In a
    container, also set `TEST_CHROMIUM_NO_SANDBOX=1`.
  - `cft-token.test.ts`: deploys a CftToken and calls `register` (cft-client), proved by the user's proof server.
    Both must be accepted. It needs cft-client's build in `TEST_CFT_CLIENT_DIR`.

The Passport and cft-client drivers (`test/passport/`, `test/cft/`) are bundled with esbuild into a directory whose
`node_modules` links to that project's own, so the driver and the project's code share one copy of every package. The
Passport drivers' providers and contract-state read are in `test/passport/stack.ts`.

`test/preprod/passport-account.ts` is not part of `npm test`, because it spends Preprod DUST. Against a running,
synced relay, it deploys one Passport account from a fresh software key (`test/passport/deploy-account.ts` with
`networkId` `preprod`), then checks four things:

- The indexer reports all 15 transactions as accepted.
- The account has exactly one device (the key's address) and its maintenance authority is retired.
- The relay wallet's DUST fell by the fees its DUST spends declared (`vFee` of each `DustSpendProcessed` event the
  indexer reports for the 15 transactions), allowing for the DUST its NIGHT generated meanwhile. The wallet declares
  a fee with the relay's fee margin above the transaction's fee, and the spend pays what it declares; the indexer's
  `fee` of each transaction is reported beside it.
- A read of the account with the same key, from a new process (`test/passport/read-account.ts`), finds that device.

`test/preprod/contract-calls.ts`, also outside `npm test`, deploys the counter fixture and calls `increment`, then
deploys a CftToken (cft-client) and calls `register`, all through a running relay. It records each transaction's indexer result and block, and each refusal with the relay's answer.

The script headers list their settings. The indexer key is the client side's own setting
(`PAGE_HOST_BLOCKFROST_PROJECT_ID`). The drivers receive the key and the relay token through the environment, never
on the command line, and cut the key from their output (`test/helpers/keyed-indexer.ts`). Blockfrost serves GraphQL
subscriptions at `<base URL>/ws`.
