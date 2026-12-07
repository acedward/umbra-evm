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
| Docs | `docs/` | `docs/runbook.md` runs the four stories with MetaMask on Preprod; `docs/deployment.md` describes the deployment; `docs/page.md` the page |
| Scripts | `scripts/` | Start and stop the whole stack on 127.0.0.1 (`stack-start.sh`, `stack-stop.sh`), the story 2 deposit (`stack-deposit.sh`), and the repository-text check |

Every service listens on 127.0.0.1 only.

## Deployment

![The user's machine holds the EVM wallet, the page and the user's proof server; the page host, the relay and UmbraDB sit behind a TLS reverse proxy; the Midnight network has a node and an indexer](docs/architecture.svg)

- MetaMask only signs; the page builds each transaction and the user's own proof server proves it.
- The relay pays the DUST fee and submits.
- UmbraDB shows the balances in MetaMask as an Ethereum JSON-RPC network; this repository has a mock of it.

Settings, addresses and the run layouts: [docs/deployment.md](docs/deployment.md).

## Licence

MIT OR Apache-2.0, at your option: [LICENSE-MIT](LICENSE-MIT), [LICENSE-APACHE](LICENSE-APACHE). Vendored code
keeps its own licence: the MIP-0018 module (`umbra-cft/contract/vendor/`, Apache-2.0, with its NOTICE) and
Passport's source (`page/vendor/passport/`, Apache-2.0).
