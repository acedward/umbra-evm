# Mock UmbraDB

A stand-in for UmbraDB's Ethereum JSON-RPC module. MetaMask adds it as a custom network and reads the balances of
private tokens (CFT contracts and the token types a Passport account holds) as ERC-20 balances.

This is a mock:

- It reads no chain. The amounts come from the page through the mock-only route `POST /mock/amounts`.
- It keeps everything in memory. Viewing keys are never written to disk, logged, or returned.
- It has no spend or signing methods.

## Run

Requires Node 24 or later. The TypeScript sources run directly.

```sh
npm install
MOCK_UMBRADB_PORT=18545 npm start
```

| Variable | Default | Meaning |
|---|---|---|
| `MOCK_UMBRADB_HOST` | `127.0.0.1` | Listen address. Only `127.0.0.1`, `::1` and `localhost` are accepted. |
| `MOCK_UMBRADB_PORT` | `0` | Port. `0` lets the system choose a free port; the chosen URL is printed. |
| `MOCK_UMBRADB_CORS_ORIGIN` | `*` | `Access-Control-Allow-Origin` for the page. |

The log has one line per request: time, HTTP method, path, status and the JSON-RPC methods called. It never contains
an API key, a viewing key or a request body.

## Routes

All routes take and return JSON. Errors are `{"error": "<message>"}` with status 400 (bad input), 403 (unknown API
key), 404, 405 or 413 (body over 1 MiB).

### `POST /api-keys`

Returns `201 {"apiKey": "<64 hex characters>"}`.

### `POST /registrations`

The body is the five values of a registration, in this order, as a JSON array:

```json
["cft-5442686", "<contract address>", "<viewing key>", "<api key>", "<evm address>"]
```

| Value | Format |
|---|---|
| kind | `cft-<version>` (a confidential token on OpenZeppelin's ConfidentialFungibleToken, such as this repository's UmbraCft) or `passport-<version>` (the Passport account); the version is described below |
| contract address | Midnight contract address: 32 bytes of hex, `0x` optional |
| viewing key | hex, up to 256 characters, `0x` optional |
| api key | a key from `POST /api-keys` |
| evm address | `0x` and 40 hex characters |

Returns `201` for a new registration and `200` if it exists already, with
`{"created": <bool>, "registration": {"kind", "version", "contractAddress", "evmAddress"}}`.

The version names the contract build, so that the real module can pick the decoder for it. It is one of:

- A release version: an optional `v`, one to three numbers without leading zeros, then SemVer's optional pre-release
  (`-alpha.5`) and build (`+build.7`) parts. Examples: `cft-0.4.0-alpha.5`, `cft-v0.4.0-alpha.5` (OpenZeppelin's tag),
  `passport-v1.2.3`, `passport-v15` (Passport tags its versions `v1` to `v15`).
- A commit: 7 to 40 lower-case hex characters. Examples: `cft-5442686`, `passport-c20d05d`, or the full 40 characters.
  Upper-case hex is refused, because git and GitHub write commits in lower case and one build should have one
  spelling.

The version is at most 64 characters. Anything else, such as `cft-`, `cft-latest`, `erc20-1` or `cft-C20D05D`, gets
`400`. The mock keeps the kind as written and does not check that the build exists. `v1.2.3` and `1.2.3`, or a short
and a full commit, are two different kinds.

### `POST /mock/amounts` (mock-only)

The page posts what an account holds. The account is the (kind, contract address, viewing key) of a
registration; the real module computes the same amounts from the chain with the viewing key.

```json
{
  "kind": "passport-c20d05d",
  "contractAddress": "<contract address>",
  "viewingKey": "<viewing key>",
  "tokens": [
    { "tokenType": "<32 bytes hex>", "amount": "1000000", "name": "Shielded B", "symbol": "SHB", "decimals": 6 }
  ]
}
```

- The kind is the registration's, version included. A registration sees only the amounts posted under its own kind.
- A `cft-…` account has exactly one entry, without `tokenType`.
- A `passport-…` account has one entry per token type, and an empty list when it holds nothing.
- `amount` is a decimal string.
- `symbol` is 2 to 11 characters and `decimals` 0 to 36, the ranges MetaMask accepts.

Each post replaces the account's earlier amounts. The answer is `200` with the header `X-Mock-Only: true` and
`{"mockOnly": true, "tokens": [<private token>]}`.

### JSON-RPC: `POST /?api-key=<key>`

Ethereum JSON-RPC 2.0, single requests or batches. A missing or unknown API key gets HTTP 401.

| Method | Answer |
|---|---|
| `eth_chainId` | `0x554d4252` |
| `net_version` | `1431126610` |
| `eth_blockNumber` | whole seconds since 2026-01-01T00:00:00Z |
| `eth_getBlockByNumber` | a synthetic empty block (no `baseFeePerGas`: legacy fees); `null` for a future block |
| `eth_getBalance`, `eth_getTransactionCount`, `eth_gasPrice` | `0x0` |
| `eth_getCode` | non-empty for a private token's address, `0x` elsewhere |
| `eth_call` to a private token | `name()`, `symbol()`, `decimals()`, `balanceOf(address)`, and `supportsInterface(bytes4)` (always false); any other selector reverts |
| `eth_call` to any other address | `0x` |
| `umbradb_listPrivateTokens` | the private tokens registered under the request's API key; optional parameter `[evmAddress]` |
| `eth_send*`, `eth_sign*`, `personal_*`, `eth_submit*`, `wallet_send*`, `eth_estimateGas`, `eth_createAccessList` | error `-32004`: the endpoint has no spend or signing methods |
| anything else | error `-32601` |

Every block tag reads the current state.

`balanceOf(holder)` is the sum of the amounts of that token held by every registration whose API key is the
request's and whose EVM address is `holder`. Any other API key or address reads 0. `name`, `symbol`, `decimals` and
`eth_getCode` answer under any API key, because a token's metadata is public on chain.

A listed private token is:

```json
{
  "address": "0x…",
  "kind": "passport-c20d05d",
  "contractAddress": "…",
  "tokenType": "…",
  "name": "Shielded B",
  "symbol": "SHB",
  "decimals": 6,
  "evmAddress": "0x…"
}
```

`tokenType` is `null` for a CFT.

## Network and token addresses

The network constants are in `src/network.ts`:

- Chain id: `0x554d4252` (ASCII "UMBR"). No chain in chainid.network's list uses it, so a transaction signed for it is
  valid on no real chain.
- Chain name: `Mock UmbraDB (Midnight Preprod)`.
- Native currency: `UMBRA`, 18 decimals.

The block number follows the clock because MetaMask caches `eth_call` and `eth_getBalance` per block. If the number
stood still, a new amount would never reach MetaMask.

A private token's address is the last 20 bytes of
`SHA-256("mock-umbradb:token:v1" ‖ contract address ‖ token type)`, written in lower-case hex:

- The contract address and the token type are the raw 32 bytes each.
- A CFT has no token type: the contract is the token.

## The page's MetaMask requests

`src/metamask.ts` imports nothing from Node, so the page can bundle it. It builds the `params` of each request:

```ts
await ethereum.request({ method: 'wallet_addEthereumChain', params: addEthereumChainParams(rpcUrlFor(mockUrl, apiKey)) });
await ethereum.request({ method: 'wallet_switchEthereumChain', params: switchEthereumChainParams() });
for (const token of tokens) {
  // tokens come from umbradb_listPrivateTokens
  await ethereum.request({ method: 'wallet_watchAsset', params: watchAssetParams(token) });
}
```

`wallet_watchAsset` adds the token on the network MetaMask has selected, so switch to the mock's network first.

## What MetaMask calls

The method list above covers what MetaMask sends to a custom network's RPC URL. Sources (MetaMask `core` at
`8d0cee5`, `metamask-extension` at `a08f9fa`):

- **Adding the network**:
  - The parameters are checked by `validateAddEthereumChainParams` in the extension's
    `app/scripts/lib/rpc-method-middleware/handlers/ethereum-chain-utils.ts`.
  - The URL's `eth_chainId` is compared only for chain ids that chainid.network lists
    (`ui/pages/confirmations/hooks/alerts/useAddEthereumChainAlerts.ts`).
- **Using the network**:
  - `eth_getBlockByNumber("latest", false)` checks for EIP-1559 (`network-controller/src/NetworkController.ts`).
  - `eth_blockNumber` is polled every 20 s (`network-controller/src/create-network-client.ts`).
  - The per-block cache is in `eth-json-rpc-middleware/src/utils/cache.ts`.
- **Watching a token**: `supportsInterface` for ERC-721 and ERC-1155, then `name`, `symbol` and `decimals`. The
  symbol and decimals must match the request (`assets-controllers/src/TokensController.ts`).
- **Balances**:
  - `eth_getBalance` (`AccountTrackerController.ts`).
  - `balanceOf` by single `eth_call`s every 30 s, because Multicall3 is used only on chains MetaMask knows
    (`TokenBalancesController.ts`, `multicall.ts`).
- **Sending**: `eth_getCode`, `eth_estimateGas`, `eth_gasPrice`, `eth_getTransactionCount`, then
  `eth_sendRawTransaction` (`transaction-controller`).
  - The mock answers the reads, so MetaMask lets the user confirm.
  - The mock refuses the estimate and the send.

`test/fixtures/metamask-openrpc.json` is an extract of the parameter schemas in
[MetaMask/api-specs `openrpc.yaml`](https://github.com/MetaMask/api-specs/blob/cfa8707dfa624ebf6a6826d7f493f310735f75eb/openrpc.yaml).
The builders are tested against that extract.

## Tests

```sh
npm test            # node:test; each test starts its own mock on 127.0.0.1 at a free port
npm run typecheck   # tsc, no output files
```

`viem` is a dev dependency, used only by the tests as a wallet-like JSON-RPC client.
