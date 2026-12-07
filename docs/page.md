# Running the page

The page is a static web app. Its host, a small Node server on 127.0.0.1, serves the built page and the Passport
circuit files, and forwards the page's indexer reads to Blockfrost's Midnight indexer with the host's own project id.
The project id never reaches the browser.

## What it needs

- Node 24 or later. The host's TypeScript runs directly.
- A Passport build compiled with its proving keys: see `passport-port/README.md`. Its folder is `PASSPORT_DIR` below.
- A relay the browser can reach, with the page's origin in `RELAY_CORS_ORIGINS`: see `relay/README.md`.
- The user's proof server: see `docs/proof-server.md`.
- For the EVM wallet card, an UmbraDB JSON-RPC; `mock-umbradb/` is a stand-in.

## Build

```sh
cd page
npm ci
npm run passport:link -- <PASSPORT_DIR>
PAGE_DIST=<output folder> npm run build
```

`passport:link` points `page/.passport-managed` at the build's compiled contract. The build pins the SHA-256 of that
contract's integrity manifest into the page, so the page refuses circuit files from any other build. The bundle goes
to `page/dist/`, or to `PAGE_DIST` when set.

## Start the host

```sh
PASSPORT_DIR=<PASSPORT_DIR> PAGE_HOST_DIST=<output folder> PAGE_HOST_SECRETS_ENV_FILE=<env file> npm run host
```

| Variable | Default | Meaning |
|---|---|---|
| `PASSPORT_DIR` | none | The Passport build; the host serves `contract/contracts/managed/account/` under `/zk/account/` |
| `PAGE_HOST_DIST` | `page/dist` | The built page |
| `PAGE_HOST_PORT` | `8080` | The port |
| `PAGE_HOST_ADDRESS` | `127.0.0.1` | A loopback address (127.x.x.x or ::1) |
| `PAGE_HOST_INDEXER_HTTP` | `https://midnight-preprod.blockfrost.io/api/v0` | The upstream GraphQL URL, with no key |
| `PAGE_HOST_INDEXER_WS` | the GraphQL URL as `ws(s)` plus `/ws` | The upstream subscription URL, with no key |
| `PAGE_HOST_BLOCKFROST_PROJECT_ID` | none | The host's Blockfrost project id; not needed for an indexer without a key |
| `PAGE_HOST_SECRETS_ENV_FILE` | none | A `KEY=value` file that holds `PAGE_HOST_BLOCKFROST_PROJECT_ID` instead |

Open `http://127.0.0.1:8080` (or `http://localhost:8080`); the host refuses any other host name. The relay's
`RELAY_CORS_ORIGINS` must list the origin you open. The indexer routes
answer only the page's own origin, so another web site cannot use the host's project id. `GET /host/status` returns the
host's request counts.

For a local network, point the host at the local indexer and set the network in the page's Config to `undeployed`:

```sh
PAGE_HOST_INDEXER_HTTP=http://127.0.0.1:8088/api/v4/graphql PAGE_HOST_INDEXER_WS=ws://127.0.0.1:8088/api/v4/graphql/ws …
```

## Config

The page's Config card holds the proof server URL, the relay URL, the relay's token, the UmbraDB URL and the network.
They are kept in the browser's local storage, except the relay's token, which is kept only for the tab.

## Tests

```sh
PASSPORT_DIR=<PASSPORT_DIR> npm test                                     # host and page modules, in Node
PASSPORT_DIR=<PASSPORT_DIR> PAGE_HOST_DIST=<output folder> npm run test:e2e   # the built page in Chromium
```

The browser tests use Playwright's headless Chromium, or the binary in `CHROMIUM_PATH`. MetaMask is an EIP-1193 stub
with a software key. Two of the browser test files run only when asked, with the settings their headers list:
`test/e2e/preprod-restore.test.ts` (`E2E_PREPROD=1`, read-only, on Preprod) and `test/e2e/proving.test.ts`
(`E2E_PROVING=1`; it creates accounts and moves tokens). The second uses `test/deposit/deposit-shielded.ts`, a test
script in which a funded Midnight wallet deposits a shielded token into a Passport account; with `PASSPORT_DIR` set,
`npm run test:deposit:build -- <folder>` bundles it against the Passport build's own packages.
