# umbra-evm

A web page where a MetaMask user opens a Midnight Passport account, holds shielded tokens in it, and uses the
network's standard confidential fungible tokens, on Midnight Preprod. MetaMask only signs: a relay pays every fee,
and the balances are read back in MetaMask through an Ethereum JSON-RPC.

| Part | Folder | What it does |
|---|---|---|
| Relay | `relay/` | Adds the DUST fee to a proved transaction from its own wallet, signs, binds and submits it |
| Page | `page/` | Connects MetaMask and asks it only for signatures; builds every Passport and confidential-token transaction in the browser, has the user's own proof server prove it and the relay pay its fee; shows progress and balances. Its host serves the page and the circuit files and forwards the page's indexer reads |
| Standard token | `umbra-cft/` | UmbraCft, the confidential token contract the page uses: OpenZeppelin's `ConfidentialFungibleToken` with an open mint and MIP-0018 metadata; its two Preprod deployments |
| Mock UmbraDB | `mock-umbradb/` | API keys, registrations, and an Ethereum JSON-RPC that answers private-token balances |
| Passport port | `passport-port/` | A patch that moves Passport PR 188 to Compact 0.36.1 and midnight-js 5.0.1 |
| Docs | `docs/` | Runbooks: `docs/runbook.md` runs the four stories with MetaMask on Preprod |
| Scripts | `scripts/` | Start and stop the whole stack on 127.0.0.1 (`stack-start.sh`, `stack-stop.sh`), the story 2 deposit (`stack-deposit.sh`), and the repository-text check |

Every service listens on 127.0.0.1 only.

## Deployment

![The user's machine holds the EVM wallet, the page and the user's proof server; the page host, the relay and UmbraDB sit behind a TLS reverse proxy; the Midnight network has a node and an indexer](docs/architecture.svg)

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
- The page host and the relay each hold their own indexer key (`PAGE_HOST_BLOCKFROST_PROJECT_ID`,
  `RELAY_BLOCKFROST_PROJECT_ID`); the indexer and the node are whichever Midnight endpoints the operator configures.
  The page talks to no node.
- This repository's mock UmbraDB stands in for UmbraDB: it reads no chain, so the page sends it the amounts it reads
  (`POST /mock/amounts`). UmbraDB itself reads the chain and needs no such call.
- `docs/runbook.md` runs every hosted service on one machine on 127.0.0.1, with no reverse proxy: the browser on the
  same machine (layout a) or through `ssh -L` forwards (layout b).
