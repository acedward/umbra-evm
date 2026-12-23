# Running the page

The page is a static web app. Its host, a small Node server on 127.0.0.1, serves the built page and the circuit files
of the page's two contracts (the Passport account and the confidential token), and forwards midnight-js's indexer
reads to Blockfrost's Midnight indexer with the host's own project id. The project id never reaches the browser. The
page's own chain reads (whether a contract exists, and the coins the Passport account holds) go to UmbraDB.

## What it needs

- Node 24 or later. The host's TypeScript runs directly.
- A Passport build compiled with its proving keys: see `passport-port/README.md`. Its folder is `PASSPORT_DIR` below.
- An UmbraCft build compiled with its proving keys (below). Its folder is `CFT_DIR` below.
- A relay the browser can reach, with the page's origin in `RELAY_CORS_ORIGINS`: see midnight-relay's `README.md`.
- The user's proof server: see `docs/proof-server.md`.
- An UmbraDB: an attested one in a Veritee TEE (`PAGE_HOST_TEE_*`), or one the page's host forwards to
  (`PAGE_HOST_UMBRADB_URL`), which nothing attests. The host does not start without one. The page reads its
  accounts' coins from it, and the EVM wallet card uses it.

## The UmbraCft build

The confidential token is UmbraCft, in this repository's `umbra-cft/` (see its README): OpenZeppelin's
`ConfidentialFungibleToken` (0.4.0-alpha.5) with an open mint and MIP-0018 metadata. The page uses tokens of this
build and deploys none. Compile it with Compact 0.36.1 (`compact update 0.36.1`), the version the page's packages
run:

```sh
cd umbra-cft
npm ci
npm run compile
```

`<CFT_DIR>` is then the `umbra-cft` folder. The proving keys take about 365 MB; `publishMetadata`'s is the largest
(180 MB). The page proves `register`, `mint`, `sweep` and `transfer`; midnight-js checks every circuit's verifier key
against the deployed token, so the build keeps all six.

## Build

```sh
cd page
npm ci
npm run passport:link -- <PASSPORT_DIR>
npm run cft:link -- <CFT_DIR>
PAGE_DIST=<output folder> npm run build
```

`passport:link` points `page/.passport-managed` at the Passport build's compiled contract, and `cft:link` points
`page/.cft-managed` at the UmbraCft build's `contract/managed` after checking that it is UmbraCft, its compiler
version and its circuits. The
build pins the SHA-256 of each contract's integrity manifest into the page, so the page refuses circuit files from any
other build. The bundle goes to `page/dist/`, or to `PAGE_DIST` when set.

## Start the host

```sh
PASSPORT_DIR=<PASSPORT_DIR> CFT_DIR=<CFT_DIR> PAGE_HOST_DIST=<output folder> PAGE_HOST_SECRETS_ENV_FILE=<env file> npm run host
```

| Variable | Default | Meaning |
|---|---|---|
| `PASSPORT_DIR` | none | The Passport build; the host serves `contract/contracts/managed/account/` under `/zk/account/` |
| `CFT_DIR` | none | The UmbraCft build; the host serves `contract/managed/` under `/zk/cft/`. Without it the page cannot use a confidential token |
| `PAGE_HOST_DIST` | `page/dist` | The built page |
| `PAGE_HOST_PORT` | `8080` | The port |
| `PAGE_HOST_ADDRESS` | `127.0.0.1` | A loopback address (127.x.x.x or ::1) |
| `PAGE_HOST_PUBLIC_ORIGIN` | none | The https origin a reverse proxy serves the page at, for example `https://preprod.evm-demo.umbradb.com`. The host then also answers that `Host`, and on it takes only that `Origin`. http only for a loopback name |
| `PAGE_HOST_INDEXER_HTTP` | `https://midnight-preprod.blockfrost.io/api/v0` | The upstream GraphQL URL, with no key |
| `PAGE_HOST_INDEXER_WS` | the GraphQL URL as `ws(s)` plus `/ws` | The upstream subscription URL, with no key |
| `PAGE_HOST_BLOCKFROST_PROJECT_ID` | none | The host's Blockfrost project id; not needed for an indexer without a key |
| `PAGE_HOST_SECRETS_ENV_FILE` | none | A `KEY=value` file that holds `PAGE_HOST_BLOCKFROST_PROJECT_ID` instead |
| `PAGE_HOST_PROOF_SERVER`, `PAGE_HOST_RELAY` | none | The site's proof server and relay (http or https URLs), which the page uses unless the user changes them in its Settings card. Read from the environment only |
| `PAGE_HOST_NETWORK` | none | The site's Midnight network (1 to 32 lower-case letters, digits or `-`), likewise; the page's default is `preprod` |
| `PAGE_HOST_UMBRADB_URL` | none | An UmbraDB base URL, for example `http://127.0.0.1:18500` (an example address, not a server that exists). The host forwards its holdings routes (`GET /holdings/sources`, `POST /holdings/sessions/open`, `POST /holdings`, `POST /holdings/sessions/close`) and its wallet routes (`POST /evm-rpc/bind`, `POST /evm-rpc/tokens`) under `/umbradb/`, for the EVM wallet card, and its chain routes (`GET /contracts/deploy`, `GET /contracts/states`, `GET /chain/blocks`, with their query) for the page's chain reads. This or `PAGE_HOST_TEE_*` is required. See "Running against a real UmbraDB" below |
| `PAGE_HOST_TEE_ATTESTATION_URL`, `PAGE_HOST_TEE_WARDEN_URL`, `PAGE_HOST_TEE_APPLICATION_ID`, `PAGE_HOST_TEE_REGISTRATION_ID` | none | An UmbraDB in a Veritee TEE, in place of `PAGE_HOST_UMBRADB_URL` (setting both, or neither, stops the host): see "UmbraDB in a TEE" below. All or none. The registration id is written as veritee.io keys it: `staging:<id>` for a registration in the staging registry, the bare id for one in production |

Open `http://127.0.0.1:8080` (or `http://localhost:8080`); the host refuses any other host name but `PAGE_HOST_PUBLIC_ORIGIN`'s
(see docs/deployment.md for hosting the page behind nginx). The relay's
`RELAY_CORS_ORIGINS` must list the origin you open. The indexer routes
answer only the page's own origin, so another web site cannot use the host's project id. `GET /host/status` returns the
host's request counts. `GET /host/config` returns the page settings that are set (`proofServer`, `relayUrl`,
`networkId`), as JSON, `{}` when none is; a bad value stops the host at start with the setting's name, and so does a
setting under its earlier name (`PAGE_HOST_TEST_*`). `scripts/stack-start.sh` sets all three to the stack's own.

For a local network, point the host at the local indexer and set `PAGE_HOST_NETWORK=undeployed`:

```sh
PAGE_HOST_INDEXER_HTTP=http://127.0.0.1:8088/api/v4/graphql PAGE_HOST_INDEXER_WS=ws://127.0.0.1:8088/api/v4/graphql/ws …
```

## The confidential token

The page uses one confidential token at a time for each MetaMask address and network: one of the network's standard
tokens (on Preprod UmbraCFT-A, 6 decimals, and UmbraCFT-C, 0 decimals; their addresses are in `umbra-cft/README.md`),
or another token of the UmbraCft build by its contract address. The page deploys no token.

The Confidential token card is closed when the page loads; its title line shows the token in use and its amounts. It
has one row per token: the network's standard tokens, and the token in use when it is not one of them. A row shows
the token's name (and its symbol when it differs), its decimals, its contract address in short form with Copy, the
account's state for it ("not registered", or "spendable X · incoming Y", as last read in this browser) and one button:
Register for use, or Mint tokens once the account is registered. A registered row also shows "Your id to receive
<symbol>", the token account id that senders pay to. "Use another token by its address" opens the address field. While
an operation runs, its token's row and the card's title line show the current step, and each disabled button says
why in its tooltip.

The first Register for use asks MetaMask for one signature, the token-key request; the page derives the token
account's two secrets from it, so the same wallet gets the same account in any browser. Every token transaction is
built in the page, proved by the user's proof server and paid by the relay; MetaMask signs nothing else.

| Action | Where | What happens |
|---|---|---|
| Register for use | The token's row, or the address field | The page checks that the contract is of the UmbraCft build (every circuit's verifier key) and reads its name, symbol and decimals; asks for the token-key request when this browser has no token key yet; then `register`s the account id and its encryption key, unless the account is registered already. An account must be registered to hold the token |
| Mint tokens | A registered token's row | Opens the amount field on the row; on a token not in use, the page switches to it first (no signature when the token key is stored). Mint is `mint` to a registered account id (the user's own when left empty); any registered account may mint any amount |
| Claim | The token's row in the balances table | `sweep`: the incoming amount becomes spendable. On a token not in use, the page switches to it first (no signature when the token key is stored) and reads its amounts from the chain, in the same operation |
| Send | The token's row in the balances table | Opens the Send card for that token; on a token not in use, the page switches to it first and reads its amounts. `transfer` to a registered account id; it arrives as the recipient's incoming amount |

The balances table lists, after the Passport account's rows, one row per token of the card that the account is
registered for, in the card's order: the token in use with the amounts just read, and each other token with the
amounts last read in this browser. A token never read in this browser, or not registered, has no row. An amount that
arrives for a token not in use shows once the page reads that token again, after a switch to it.

The page shows and takes amounts in the token's unit: 100,000 base units of UmbraCFT-A are 0.1; UmbraCFT-C has no
decimals, so its amounts are whole numbers (100,000 base units are 100000, and "5.5" is refused). Amounts on chain are
encrypted. The page reads them with the account's key: it finds an amount up to 2^32 base units by search, and a
larger one only when it equals the amount last read in this browser or a sum of the account's credit memos. 2^32 base
units are about 4,295 UmbraCFT-A and 4,294,967,296 UmbraCFT-C. The page cannot spend a balance it cannot read. The
viewing key UmbraDB gets (the ElGamal secret scalar, 32 bytes little-endian) reads the amounts and cannot spend them.

## UmbraDB in the EVM wallet

With an UmbraDB on the site (`PAGE_HOST_TEE_*`, or `PAGE_HOST_UMBRADB_URL`), the EVM wallet card shows UmbraDB's own
reads of the chain in MetaMask. The page sends UmbraDB no amounts. Without one, the card is hidden. The card has
three numbered steps, each its own press, so that the user sees what UmbraDB runs before any key of theirs is sent:

1. **Verify UmbraDB** ("Check what UmbraDB is running"). For an UmbraDB in a TEE, the page verifies its attestation
   (see "UmbraDB in a TEE" below) and sends nothing of the user's. The step then lists what the verification
   established, each with what it means:
   - **Hardware:** AMD SEV-SNP, and how many of the hardware checks passed in this page.
   - **Registration:** the deployment's registration id, under its application id, with Copy, and a link to it on
     veritee.io, the registry's explorer, which shows its measurements and the verifications the Warden recorded.
   - **Software:** whether the Warden matched the measurements with the registration, and the Warden's record (job id)
     when it gives one.
   - **App disk:** the dm-verity root hash of the software image running in the enclave, with Copy.
   - **Channel:** the enclave's key that the session is encrypted to.

   The registration and the app disk are what the audience compares with the public registry and the build they
   name. Pressing Verify again verifies afresh. For a forwarded UmbraDB, the step says that it is not attested and
   that nothing proves what software runs there.
2. **Share viewing keys** ("Let UmbraDB read your balances"), enabled once step 1 is done in this page load. It opens
   one UmbraDB session with the credentials of the Passport account (its contract address and X25519 inbox secret) and
   of each registered confidential token (its contract address and the viewing key, once the token key is signed).
   This is the only request that carries a key. UmbraDB binds the session to the wallet's address and answers the
   network: its name, chain id, currency, and an RPC URL that names the session. The page keeps the session in this
   wallet's storage (its token and a digest of the credentials, never a key) and reuses it while UmbraDB knows it and
   the credentials are the same. A new token, a rotated key, or an UmbraDB that forgot the session (a restart) opens a
   new one, and closes the old one when it can. The step shows as done while a session is kept for the current
   credentials.
3. **Add to MetaMask** ("Show them in MetaMask"), enabled once a session is kept for the current credentials. It
   binds the kept session again (sending its token, no key), asks the wallet to add the session's network
   (`wallet_addEthereumChain`) when the wallet was not given its RPC URL from this page yet, switches to it (adding it
   when the wallet does not know the chain, error 4902), then watches each token UmbraDB lists (`POST /evm-rpc/tokens`)
   with `wallet_watchAsset`, name included: MetaMask 13.60.0 shows a token's name only when the request gives it, and
   never calls the token's `name()`. A token MetaMask would refuse (a symbol over 11 characters) is skipped and named
   in the step. UmbraDB must have its `holdings-evm-rpc` `publicUrl` set, as the wallet needs a full URL: https, or
   http on `localhost` or `127.0.0.1`.

**Add them by hand instead**, under step 3, shows the kept session's network fields (its RPC URL with the session token
cut to 4 characters; Copy copies the full URL) and the Custom token fields of each token; before a session is open it
says to share the viewing keys first.

After a reload, step 1 must be done again before step 2; step 3 works with the kept session.

**End UmbraDB session** asks UmbraDB to close the kept session (`POST /holdings/sessions/close`), so the RPC URL in
the wallet answers nothing more, and forgets it here. The next Share viewing keys opens a new session. A session
UmbraDB had already ended (`closed: false`) is forgotten too. When UmbraDB cannot be reached, the page keeps the record,
so you can try again. A page can add a network to a wallet but not remove one, so the step names the network to delete
in MetaMask's network menu; its watched tokens go with it.

The wallet then reads balances from UmbraDB itself, through Multicall3 on this network. MetaMask can keep showing an
earlier 0 until it reads again: switching to another network and back makes it read.

### Compare UmbraDB with this page

Compare UmbraDB with this page, under the three steps, compares UmbraDB's holdings with the page's own reads; it needs
step 1. It reads the balances first, as Refresh does. Then it opens one UmbraDB session for each account, reads that
session's holdings and closes it:

- **Passport account:** the credential is the account's contract address and its X25519 inbox secret. Each token type
  compares the sum of the page's unspent coins with UmbraDB's shielded amount. UmbraDB's unshielded holdings get rows
  of their own, which the page does not read.
- **Confidential token, for each registered token:** the credential is the token's contract address and the viewing
  key. Spendable and incoming are compared with UmbraDB's `spendable` and `pending` parts. A token not in use compares
  the amounts last read in this browser.

Amounts are compared in base units. UmbraDB answers at its last committed block, so a transaction in the last few
blocks can show as a difference until UmbraDB has followed it. A credential UmbraDB refuses, such as a token it does
not follow, shows its reason on that account's rows. These sessions' credentials go only to that UmbraDB: over the
attested channel, or through the page's own host, which logs only the route and the status.

### Running against a real UmbraDB

The page calls UmbraDB's routes by area, with no `/v1`, as UmbraDB `main` at `07fe26334` serves them. The paths were
checked against that revision's sources; no real UmbraDB has answered this page on them yet.

| Call | Route | Sent |
| --- | --- | --- |
| The sources a credential may name | `GET /holdings/sources` | through the host only; the page does not call it |
| Open a session | `POST /holdings/sessions/open` | by the page |
| Read the holdings | `POST /holdings` | by the page |
| Close a session | `POST /holdings/sessions/close` | by the page |
| Bind the session to the wallet's address | `POST /evm-rpc/bind` | by the page |
| List the session's tokens | `POST /evm-rpc/tokens` | by the page |
| The wallet's JSON-RPC | `POST /evm-rpc/rpc/<session token>` | by MetaMask itself, never through the host |
| Whether a contract exists, and its deploy height | `GET /contracts/deploy?address=` | by the page, before Restore and Register for use sign anything |
| The heights at which the Passport account's state changed | `GET /contracts/states?address=&since=` | by the page, when it reads the account's coins |
| Each of those blocks' coin outputs and spends | `GET /chain/blocks?from=&to=&include=zswap` | likewise |

The chain reads carry no key. The page keeps what it read of the account's coins in the browser and asks only for
blocks newer than the last read. UmbraDB answers `contract-not-found` (404) for an address it knows no deploy of, and
reads finalized blocks only, a few blocks behind the tip: a coin from the last few blocks shows as waiting for its
index until a later read. These three routes were checked against UmbraDB 0.10.0 on Preprod, and the commitments,
Merkle indexes and nullifiers it gives against the ledger's own decoding of the same transactions.

The holdings read is the area's root: `/holdings/` (with a trailing slash) and `/holdings/holdings` answer 404, on
UmbraDB and on the host. An UmbraDB from before the routes were named by area serves `/holdings-rest-api/v1/…` and
`/holdings-evm-rpc/v1/…` instead, and answers 404 to every call of this page.

- **MetaMask must reach the server.** The server's `holdings-evm-rpc` module needs its `publicUrl` set to the address
  the browser reaches the server at: `https`, or `http` on `localhost` or `127.0.0.1`. The page refuses any other
  RPC URL, as MetaMask would. MetaMask calls `<publicUrl>/evm-rpc/rpc/<session token>` directly, so a server in a TEE
  serves that route on its public site.
- **The server needs more than the two modules the page calls.** It runs `confidential-holdings`, `holdings-rest-api`
  and `holdings-evm-rpc`, the source `holdings-passport`, and the source `holdings-oz-cft` with each confidential token
  contract in use listed in its `contracts` setting, on a database synced on the page's network. The wallet card opens
  one session with every credential, so one credential the server has no source for refuses the whole session.
- **End the session before changing servers.** The page keeps one session record. A record for another server is not
  used, and the next session replaces it, so the old session stays open on the old server: UmbraDB's sessions do not
  expire. Press End UmbraDB session first, then change `PAGE_HOST_UMBRADB_URL`.

**A network MetaMask saved under the old paths.** A network added before the routes were named by area holds the RPC
URL `<publicUrl>/holdings-evm-rpc/v1/rpc/<session token>`, which answers 404. Delete that network in MetaMask's network
menu, then Share viewing keys and Add to MetaMask. What MetaMask does with a new RPC URL for a chain id it already
holds has not been tried.

## UmbraDB in a TEE

With `PAGE_HOST_TEE_*` set, UmbraDB runs in a Veritee confidential VM (AMD SEV-SNP), and the page checks it before
sending it a key. It uses `@veritee-io/attestation-verifier` and runs these phases when Verify UmbraDB is pressed
(step 1 of the EVM wallet card), when the page first reads the chain from UmbraDB, and again whenever the verified
session has run out by the time another UmbraDB call is made. Each phase shows in the step's note, and the EVM wallet card then lists what the verification established.
Nothing of the user's is sent during verification: the keys go only in step 2, after the user has seen it.

1. **Evidence.** The page fetches the SNP report and the attestation, with a new nonce, and the enclave's key.
2. **Registration.** This is the configured registration id, without its `staging:` prefix. The page reads no
   registry.
3. **Hardware checks.** These are six of the library's own checks:
   - the report is signed by the VCEK, which chains to AMD's root certificates (shipped in the library);
   - the report data and the enclave's key are bound into the report;
   - the TPM's attestation key is extracted, and the TPM quote's signature and PCR digest check out.
4. **The Warden.** The Warden reads the public registry itself and checks that the registration belongs to the
   application ID. It then compares the evidence's measurements with the registration: the report fields, PCRs
   0–4, and the app disk and TLS key in PCR 15. The library would otherwise make these three checks against a
   ledger read. They are left to the Warden, so the Warden stays in the trust boundary for which software runs. This
   is the arrangement the Veritee maintainers suggested for the staging Warden. It needs no indexer, and reading the
   registry itself would make the page answer for that lookup.
5. **The attested channel.** An AKX handshake binds the channel to the enclave's key.

UmbraDB's session routes then go over that channel, encrypted to the enclave: `sessions/open`, `holdings`,
`sessions/close`, `bind` and `tokens`. On the TEE deployment, `sessions/open` exists only there. MetaMask still
calls the RPC URL that `bind` gives, on UmbraDB's public site. The page's chain reads (`/contracts/deploy`,
`/contracts/states`, `/chain/blocks`) go over the same channel, so the deployment's proxy allowlist must admit them.
A verification a chain read made sends no key and does not count as step 1: step 2 stays disabled until the user has
pressed Verify UmbraDB.

If any phase fails, the step fails, and the page never falls back to an unattested UmbraDB. A registration id the
Warden doesn't know fails at phase 4 with `unknown dapp_id`. The verified session is kept until the library's TTL
runs out (one hour), and the library verifies again when the channel drops. The activity log has one entry per
verification, which lists each check. The first verification takes about 10 seconds, mostly waiting on the Warden.

Neither the attestation host nor the Warden sends CORS headers, so the page's host relays them under `/tee/`. It
relays only the paths the verifier uses. The relay sees public evidence and ciphertext. It can delay or drop them,
but it cannot read or forge them.

Each new deployment has a new registration id: the registry entry that its registration on the Warden creates. Each
network's deployment also has its own application id, and the Warden refuses a registration under another one.
`PAGE_HOST_TEE_REGISTRATION_ID` names the registration as veritee.io keys it, so it also says which registry the
registration is in: `staging:<id>` for the staging registry, the bare id for production. The host gives the Warden
the bare id, and the page links `https://veritee.io/#explorer/reg/<that value>`. As an
example, for the deployments verified on 12-22 through the staging Warden (the stack's `UMBRADB_TEE_*`), the settings
were:

| Setting | Preprod | Preview |
| --- | --- | --- |
| `PAGE_HOST_TEE_ATTESTATION_URL` | `https://attestation.preprod.umbradb-tee.zkdojo.com` | `https://attestation.preview.umbradb-tee.zkdojo.com` |
| `PAGE_HOST_TEE_WARDEN_URL` | `https://staging.warden.wastedp.io` | `https://staging.warden.wastedp.io` |
| `PAGE_HOST_TEE_APPLICATION_ID` | `dc9abfe42f01b35fec8c6ec6a551332553b6fff773f2b97f989d953939fcd5e6` | `3a27bec420283cb82841c0da13cc0dd1f0163bc975a8a695fa3991df88a28be0` |
| `PAGE_HOST_TEE_REGISTRATION_ID` | [`staging:f3d03b2eaa92d150d4522ceda6c27b20e814caa8c98f750231b47eed2a79ce39`](https://veritee.io/#explorer/reg/staging:f3d03b2eaa92d150d4522ceda6c27b20e814caa8c98f750231b47eed2a79ce39) | [`staging:671353fc528f0d9f136d50254b24e4f2dbd1bbcbb6696dfb7d5d58dea32ce00c`](https://veritee.io/#explorer/reg/staging:671353fc528f0d9f136d50254b24e4f2dbd1bbcbb6696dfb7d5d58dea32ce00c) |

## Settings

The page's Settings card holds the proof server URL, the relay URL and the network. The site gives their values
(`GET /host/config`, from `PAGE_HOST_PROOF_SERVER`, `PAGE_HOST_RELAY` and `PAGE_HOST_NETWORK`), so a page opened fresh
needs nothing entered. A value the user changes and saves is kept in the browser's local storage, and only the values
that differ from the site's are kept, so a change on the site reaches every browser that did not change that setting
itself. Use this site's settings forgets the user's values. The card is closed on every load; its title line shows the
network, "no relay" when none is set, and whether the site's or the user's own settings are in use. A change to any
of the three reloads a connected page. The page sends the relay no token: run the relay without `RELAY_TOKEN`.

The start button reads Reconnect when this browser holds an account of the address the wallet shows the page
(`eth_accounts`), and Create account otherwise. When the wallet shows no address (it is locked, or has not allowed the
page in this tab yet), the button reads Reconnect if this browser holds an account of any address on the network. The
start card's title and text follow the button. Pressing it connects first; the operation follows the address the
wallet then connects.

## Tests

```sh
PASSPORT_DIR=<PASSPORT_DIR> CFT_CLIENT_DIR=<cft-client checkout> npm test                      # host and page modules, in Node
PASSPORT_DIR=<PASSPORT_DIR> CFT_DIR=<CFT_DIR> PAGE_HOST_DIST=<output folder> npm run test:e2e   # the built page in Chromium
```

With `CFT_CLIENT_DIR` set to a checkout of [cft-client](https://github.com/SundaeSwap-finance/cft-client), the Node
tests also compare the page's token reading with cft-client's own reader of OpenZeppelin's token state; without it
that test is skipped.

The Node tests also run the repository-text check, `node scripts/check-repo-text.mjs` from the repository root. It
fails when a tracked file refers to a planning document instead of stating what the code does, and prints each such
line. Its header lists what it looks for.

The browser tests use Playwright's headless Chromium, or the binary in `CHROMIUM_PATH`. MetaMask is an EIP-1193 stub
with a software key. Three of the browser test files run only when asked, with the settings their headers list:
`test/e2e/preprod-restore.test.ts` (`E2E_PREPROD=1`, read-only, on Preprod), `test/e2e/proving.test.ts`
(`E2E_PROVING=1`; it creates accounts and moves tokens) and `test/e2e/cft.test.ts` (`E2E_PROVING=1` with `CFT_DIR`;
it uses the network's first standard token or the one `E2E_CFT_TOKEN` names, or on a network without one an UmbraCft
token it deploys from Node, then registers two accounts, mints, claims and sends). The second uses
`test/deposit/deposit-shielded.ts`, a test script in which a funded Midnight wallet deposits a shielded token into a
Passport account; with `PASSPORT_DIR` set, `npm run test:deposit:build -- <folder>` bundles it against the Passport
build's own packages.
