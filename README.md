# umbra-evm

A web page where a MetaMask user opens a Midnight Passport account, holds shielded tokens in it, and deploys and uses
a confidential fungible token, on Midnight Preprod. MetaMask only signs: a relay pays every fee, and the balances are
read back in MetaMask through an Ethereum JSON-RPC.

| Part | Folder | What it does |
|---|---|---|
| Relay | `relay/` | Adds the DUST fee to a proved transaction from its own wallet, signs, binds and submits it |
| Page | `page/` | Connects MetaMask and asks it only for signatures; builds every Passport and confidential-token transaction in the browser, has the user's own proof server prove it and the relay pay its fee; shows progress and balances. Its host serves the page and the circuit files and forwards the page's indexer reads |
| Mock UmbraDB | `mock-umbradb/` | API keys, registrations, and an Ethereum JSON-RPC that answers private-token balances |
| Passport port | `passport-port/` | A patch that moves Passport PR 188 to Compact 0.36.1 and midnight-js 5.0.1 |
| Docs | `docs/` | Runbooks: `docs/runbook.md` runs the four stories with MetaMask on Preprod |
| Scripts | `scripts/` | Start and stop the whole stack on 127.0.0.1 (`stack-start.sh`, `stack-stop.sh`), the story 2 deposit (`stack-deposit.sh`), and the repository-text check |

Every service listens on 127.0.0.1 only.
