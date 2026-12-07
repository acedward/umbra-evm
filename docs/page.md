# Running the page

The page is a static web app. Its host, a small Node server on 127.0.0.1, serves the built page and the circuit files
of the page's two contracts (the Passport account and the confidential token), and forwards the page's indexer reads
to Blockfrost's Midnight indexer with the host's own project id. The project id never reaches the browser.

## What it needs

- Node 24 or later. The host's TypeScript runs directly.
- A Passport build compiled with its proving keys: see `passport-port/README.md`. Its folder is `PASSPORT_DIR` below.
- A CftToken build compiled with its proving keys (below). Its folder is `CFT_DIR` below.
- A relay the browser can reach, with the page's origin in `RELAY_CORS_ORIGINS`: see `relay/README.md`.
- The user's proof server: see `docs/proof-server.md`.
- For the EVM wallet card, an UmbraDB JSON-RPC; `mock-umbradb/` is a stand-in.

## The CftToken build

The confidential token is `CftToken` from [cft-client](https://github.com/SundaeSwap-finance/cft-client) at commit
`1e801e1f500ffeb70d41a5da53ac3de256825da8`: OpenZeppelin's `ConfidentialFungibleToken` (0.4.0-alpha.5) with one
minter and a `publishMetadata` circuit for MIP-0018 metadata. The page drives the compiled contract and contains none
of cft-client's code. Compile it with Compact 0.36.1 (`compact update 0.36.1`), the version the page's packages
run:

```sh
git clone https://github.com/SundaeSwap-finance/cft-client.git <CFT_DIR>
cd <CFT_DIR>
git checkout 1e801e1f500ffeb70d41a5da53ac3de256825da8
npm ci
compact compile +0.36.1 contract/CftToken.compact contract/managed
```

The proving keys take about 365 MB; `publishMetadata`'s is the largest (180 MB).

## Build

```sh
cd page
npm ci
npm run passport:link -- <PASSPORT_DIR>
npm run cft:link -- <CFT_DIR>
PAGE_DIST=<output folder> npm run build
```

`passport:link` points `page/.passport-managed` at the Passport build's compiled contract, and `cft:link` points
`page/.cft-managed` at the CftToken build's `contract/managed` after checking its compiler version and circuits. The
build pins the SHA-256 of each contract's integrity manifest into the page, so the page refuses circuit files from any
other build. The bundle goes to `page/dist/`, or to `PAGE_DIST` when set.

## Start the host

```sh
PASSPORT_DIR=<PASSPORT_DIR> CFT_DIR=<CFT_DIR> PAGE_HOST_DIST=<output folder> PAGE_HOST_SECRETS_ENV_FILE=<env file> npm run host
```

| Variable | Default | Meaning |
|---|---|---|
| `PASSPORT_DIR` | none | The Passport build; the host serves `contract/contracts/managed/account/` under `/zk/account/` |
| `CFT_DIR` | none | The CftToken build; the host serves `contract/managed/` under `/zk/cft/`. Without it the page cannot deploy or use a confidential token |
| `PAGE_HOST_DIST` | `page/dist` | The built page |
| `PAGE_HOST_PORT` | `8080` | The port |
| `PAGE_HOST_ADDRESS` | `127.0.0.1` | A loopback address (127.x.x.x or ::1) |
| `PAGE_HOST_INDEXER_HTTP` | `https://midnight-preprod.blockfrost.io/api/v0` | The upstream GraphQL URL, with no key |
| `PAGE_HOST_INDEXER_WS` | the GraphQL URL as `ws(s)` plus `/ws` | The upstream subscription URL, with no key |
| `PAGE_HOST_BLOCKFROST_PROJECT_ID` | none | The host's Blockfrost project id; not needed for an indexer without a key |
| `PAGE_HOST_SECRETS_ENV_FILE` | none | A `KEY=value` file that holds `PAGE_HOST_BLOCKFROST_PROJECT_ID` instead |
| `PAGE_HOST_TEST_PROOF_SERVER`, `PAGE_HOST_TEST_RELAY`, `PAGE_HOST_TEST_UMBRA` | none | A test stack's proof server, relay and UmbraDB JSON-RPC (http or https URLs), offered to the Config card's Use test values. Read from the environment only |
| `PAGE_HOST_TEST_NETWORK` | none | The test stack's network for the same button (1 to 32 lower-case letters, digits or `-`) |

Open `http://127.0.0.1:8080` (or `http://localhost:8080`); the host refuses any other host name. The relay's
`RELAY_CORS_ORIGINS` must list the origin you open. The indexer routes
answer only the page's own origin, so another web site cannot use the host's project id. `GET /host/status` returns the
host's request counts. `GET /host/test-config` returns the `PAGE_HOST_TEST_*` values that are set, as JSON, or 204
when none is; a bad value stops the host at start with the setting's name. `scripts/stack-start.sh` sets all four.

For a local network, point the host at the local indexer and set the network in the page's Config to `undeployed`:

```sh
PAGE_HOST_INDEXER_HTTP=http://127.0.0.1:8088/api/v4/graphql PAGE_HOST_INDEXER_WS=ws://127.0.0.1:8088/api/v4/graphql/ws …
```

## The confidential token

The page holds one confidential token at a time for each MetaMask address and network. Its first token action asks
MetaMask for one signature, the token-key request; the page derives the token account's two secrets from it, so the
same wallet gets the same account in any browser. Every token transaction is built in the page, proved by the user's
proof server and paid by the relay; MetaMask signs nothing else.

| Action | What happens on chain |
|---|---|
| Deploy token | The contract, with the user's token account as its only minter, then `publishMetadata` with the name, symbol and decimals as a MIP-0018 event |
| Use token | Nothing: the page reads the token's name, symbol, decimals and minter |
| Register | `register`: the account id and its encryption key; an account must be registered to hold the token |
| Mint (minter only) | `mint` to a registered account id (the user's own when left empty) |
| Claim | `sweep`: the incoming amount becomes spendable |
| Send | `transfer` to a registered account id; it arrives as the recipient's incoming amount |

Amounts on chain are encrypted. The page reads them with the account's key; it finds amounts up to 2^32 base units,
and cannot spend a balance above that. With UmbraDB set, the page registers the account as kind `cft-1e801e1` with
its viewing key (the ElGamal secret scalar, 32 bytes little-endian): it reads the amounts and cannot spend them. The
amount it posts is the spendable plus the incoming amount.

## Config

The page's Config card holds the proof server URL, the relay URL, the relay's token, the UmbraDB URL, the network and
the UmbraDB indexer URL. They are kept in the browser's local storage, except the relay's token, which is kept only
for the tab. The card is closed on every load; its title line shows the network and whether the relay and UmbraDB are
set. When the page's host offers test values, the card has a Use test values button: it fills the proof server, relay,
UmbraDB and network fields with them, never the token, and saves nothing until Save. The UmbraDB indexer
(default `https://preprod-umbradb.zkdojo.com`) is saved only: the page calls nothing with it, and saving a change to
it alone does not reload the page. A change to any of the other four reloads a connected page.

The start button reads Reconnect when this browser holds an account of the address the wallet shows the page, and
Create account otherwise.

## Tests

```sh
PASSPORT_DIR=<PASSPORT_DIR> CFT_CLIENT_DIR=<CFT_DIR> npm test                                  # host and page modules, in Node
PASSPORT_DIR=<PASSPORT_DIR> CFT_DIR=<CFT_DIR> PAGE_HOST_DIST=<output folder> npm run test:e2e   # the built page in Chromium
```

With `CFT_CLIENT_DIR` set to the cft-client checkout, the Node tests also compare the page's token reading and its
metadata payload with cft-client's own code; without it those tests are skipped.

The Node tests also run the repository-text check, `node scripts/check-repo-text.mjs` from the repository root. It
fails when a tracked file refers to a planning document instead of stating what the code does, and prints each such
line. Its header lists what it looks for.

The browser tests use Playwright's headless Chromium, or the binary in `CHROMIUM_PATH`. MetaMask is an EIP-1193 stub
with a software key. Three of the browser test files run only when asked, with the settings their headers list:
`test/e2e/preprod-restore.test.ts` (`E2E_PREPROD=1`, read-only, on Preprod), `test/e2e/proving.test.ts`
(`E2E_PROVING=1`; it creates accounts and moves tokens) and `test/e2e/cft.test.ts` (`E2E_PROVING=1` with `CFT_DIR`
and `CFT_CLIENT_DIR`; it deploys a confidential token, registers two accounts, mints, claims and sends). The second
uses `test/deposit/deposit-shielded.ts`, a test
script in which a funded Midnight wallet deposits a shielded token into a Passport account; with `PASSPORT_DIR` set,
`npm run test:deposit:build -- <folder>` bundles it against the Passport build's own packages.
