# Deployment

![The user's machine holds the EVM wallet, the page and the user's proof server; the page host, the relay and UmbraDB sit behind a TLS reverse proxy; the Midnight network has a node and an indexer](architecture.svg)

- The proof server on the user's machine is the user's own in every deployment: the page's transactions carry the
  user's private inputs. The page sends it each transaction with the circuit's keys and gets the proof back.
- The relay box includes the relay's own proof server, which proves the DUST spend that pays the fee. The relay adds
  that fee from its wallet, signs, binds and submits the transaction.
- Each hosted service listens on loopback only, enforced by its configuration (`PAGE_HOST_ADDRESS`, `RELAY_HOST`,
  `MOCK_UMBRADB_HOST`); on a server a TLS reverse proxy gives each its public address.
- The page host accepts only a `Host` header that names its loopback address or `localhost` with its port, and its
  indexer routes only requests with no `Origin` or the `Origin` `http://<that Host>`: a reverse proxy in front of it
  sends that `Host` and `Origin`. The relay answers the origins in `RELAY_CORS_ORIGINS`, and the mock UmbraDB sends
  the one in `MOCK_UMBRADB_CORS_ORIGIN`.
- The page host serves the circuit files of the Passport build (`PASSPORT_DIR`) and of the UmbraCft build
  (`CFT_DIR`, from `umbra-cft/`). The page deploys no token: it uses the network's standard UmbraCft tokens, already
  deployed (`umbra-cft/README.md`).
- The page host and the relay each hold their own indexer key (`PAGE_HOST_BLOCKFROST_PROJECT_ID`,
  `RELAY_BLOCKFROST_PROJECT_ID`); the indexer and the node are whichever Midnight endpoints the operator configures.
  The page talks to no node.
- This repository's mock UmbraDB stands in for UmbraDB: it reads no chain, so the page sends it the amounts it reads
  (`POST /mock/amounts`). UmbraDB itself reads the chain and needs no such call.
- `docs/runbook.md` runs every hosted service on one machine on 127.0.0.1, with no reverse proxy: the browser on the
  same machine (layout a) or through `ssh -L` forwards (layout b).
