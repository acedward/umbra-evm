# umbra-evm

A web page where a MetaMask user opens a Midnight Passport account, holds shielded tokens in it, and uses the
network's standard confidential fungible tokens, on Midnight Preprod. MetaMask sends no transaction: it signs, a relay
pays every fee, and the balances are read back in MetaMask through an Ethereum JSON-RPC.

![The user's machine holds the EVM wallet, the page and the user's proof server; the page host, the relay and UmbraDB sit behind a TLS reverse proxy; the Midnight network has a node and an indexer](docs/architecture.svg)

- **MetaMask sends no transaction**: the page builds each one and the user's own proof server proves it.
- **The relay pays the DUST fee** and submits.
- **Balances in MetaMask**: UmbraDB shows them as an Ethereum JSON-RPC network. The page reaches a real UmbraDB,
  attested in a TEE when the site configures one, and sends it read-only viewing keys only after the user has checked
  what it runs ([docs/page.md](docs/page.md#umbradb-in-the-evm-wallet)).
- **Local only**: every service listens on 127.0.0.1.

## What it holds

| Part | Folder | What it does |
|---|---|---|
| Page | `page/` | Connects MetaMask, builds every Passport and confidential-token transaction in the browser, shows progress and balances ([docs/page.md](docs/page.md)) |
| Relay | `relay/` | Adds the DUST fee to a proved transaction from its own wallet, signs, binds and submits it ([README](relay/README.md)) |
| Standard token | `umbra-cft/` | UmbraCft, the confidential token contract the page uses ([README](umbra-cft/README.md)) |
| Passport port | `passport-port/` | A patch that moves Passport PR 188 to Compact 0.36.1 and midnight-js 5.0.1 ([README](passport-port/README.md)) |
| Scripts | `scripts/` | Start and stop the whole stack, and the deposit of story 2 |

## Quick start

On one computer it needs Docker, Node 24 or later, and about 20 GB of memory for Docker: Passport's largest proofs use
about 17 GiB. It also needs a Passport build and an UmbraCft build with their proving keys, a Midnight Preprod node,
a Preprod wallet with DUST for the relay, two Blockfrost project ids, and a browser with MetaMask.
[docs/runbook.md](docs/runbook.md) prepares each of them, step by step. Then:

```sh
cp scripts/stack.conf.example ~/umbra-evm.conf   # outside the repository; fill in every value
scripts/stack-start.sh ~/umbra-evm.conf          # prints the page's URL; the page needs nothing entered
scripts/stack-stop.sh ~/umbra-evm.conf
```

The runbook then walks through four stories with MetaMask: create a Passport account, hold a shielded token in it,
use a confidential token, and see the balances in MetaMask.

## Configuration

The stack's settings are one file of `KEY=value` lines, copied from `scripts/stack.conf.example`. The ones to fill in
first:

| Setting | What it is |
|---|---|
| `SECRETS_FILE` | A file of mode 600 with the relay wallet's mnemonic and the two Blockfrost project ids |
| `PASSPORT_DIR`, `CFT_DIR` | The Passport build and the UmbraCft build, each compiled with its proving keys |
| `NODE_WS` | A Midnight Preprod node's WebSocket URL; the relay submits through it |
| `RELAY_STATE_DIR` | The relay's wallet state: with one saved the relay syncs in a minute or two, without one in hours |
| `UMBRADB_URL`, `UMBRADB_TEE_*` | Optional: the UmbraDB behind the page's EVM wallet card, plain or attested in a TEE; with neither, the page shows no such card |
| `PAGE_PORT`, `RELAY_PORT`, `USER_PROOF_PORT`, `RELAY_PROOF_PORT` | The ports on 127.0.0.1: 18480, 18481, 18483 and 18484 |

`scripts/stack.conf.example` describes every setting; [docs/deployment.md](docs/deployment.md) has the addresses and
the run layouts.

## Documentation

| | |
|---|---|
| [docs/runbook.md](docs/runbook.md) | The four stories with MetaMask on Preprod, from what you need to what to do when something goes wrong |
| [docs/deployment.md](docs/deployment.md) | The deployment: settings, addresses and run layouts |
| [docs/page.md](docs/page.md) | The page: its build, its host, the confidential token, UmbraDB in the EVM wallet |
| [docs/proof-server.md](docs/proof-server.md) | The user's own proof server |

## Licence

MIT OR Apache-2.0, at your option: [LICENSE-MIT](LICENSE-MIT), [LICENSE-APACHE](LICENSE-APACHE). Vendored code
keeps its own licence: the MIP-0018 module (`umbra-cft/contract/vendor/`, Apache-2.0, with its NOTICE) and
Passport's source (`page/vendor/passport/`, Apache-2.0).
