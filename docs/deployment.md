# Deployment

![The user's machine holds the EVM wallet, the page and the user's proof server; the page host, the relay and UmbraDB sit behind a TLS reverse proxy; the Midnight network has a node and an indexer](architecture.svg)

- The proof server on the user's machine is the user's own in every deployment: the page's transactions carry the
  user's private inputs. The page sends it each transaction with the circuit's keys and gets the proof back.
- The relay is midnight-relay, its own repository and deployment, shared with other projects; its README describes
  its settings. It includes its own proof server, which proves the DUST spend that pays the fee. The relay adds that
  fee from its wallet, signs, binds and submits the transaction. The page calls it at the URL the page host gives.
- Each hosted service listens on loopback only, enforced by its configuration (`PAGE_HOST_ADDRESS`, and the relay's
  `RELAY_HOST`); on a server a TLS reverse proxy gives each its public address.
- The page host accepts only a `Host` header that names its loopback address or `localhost` with its port, and its
  indexer routes only requests with no `Origin` or the `Origin` `http://<that Host>`: a reverse proxy in front of it
  sends that `Host` and `Origin`. The relay answers the origins in its `RELAY_CORS_ORIGINS`, which must list the
  page's public origin.
- The page host serves the circuit files of the Passport build (`PASSPORT_DIR`) and of the UmbraCft build
  (`CFT_DIR`, from `umbra-cft/`). The page deploys no token: it uses the network's standard UmbraCft tokens, already
  deployed (`umbra-cft/README.md`).
- The page host and the relay each hold their own indexer key (`PAGE_HOST_BLOCKFROST_PROJECT_ID`, and the relay's
  `RELAY_BLOCKFROST_PROJECT_ID`); the indexer and the node are whichever Midnight endpoints each operator configures.
  The page talks to no node.
- The page host gives the page the site's settings at `GET /host/config`: the user's proof server
  (`PAGE_HOST_PROOF_SERVER`), the relay (`PAGE_HOST_RELAY`) and the Midnight network (`PAGE_HOST_NETWORK`). The page
  uses them unless the user changes one in its Settings card, which keeps only the changed values in the browser.
  `scripts/stack-start.sh` sets them to the stack's own proof server, the running relay at `RELAY_URL` and
  `NETWORK_ID`.
- The page sends the relay no token, so the relay it uses must run without `RELAY_TOKEN`. On a test network its DUST
  regenerates, so it pays the fee for anyone who reaches it.
- UmbraDB is optional. The page host either forwards UmbraDB's holdings and wallet routes to `PAGE_HOST_UMBRADB_URL`,
  which nothing attests, or relays to an UmbraDB in a Veritee TEE named by `PAGE_HOST_TEE_*`, whose attestation the
  page verifies before it sends a key; the stack sets these from `UMBRADB_URL` or `UMBRADB_TEE_*`. UmbraDB reads the
  chain itself: the page sends it viewing keys, never amounts. MetaMask calls UmbraDB's RPC URL directly, so UmbraDB's
  public address must be one the browser reaches. With neither set, the page shows no EVM wallet card.
- `docs/runbook.md` runs every hosted service on one machine on 127.0.0.1, with no reverse proxy: the browser on the
  same machine (layout a) or through `ssh -L` forwards (layout b).
