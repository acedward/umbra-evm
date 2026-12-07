# umbra-evm

A web page where a MetaMask user opens a Midnight Passport account, holds shielded tokens in it, and deploys and uses
a confidential fungible token, on Midnight Preprod. MetaMask only signs: a relay pays every fee, and the balances are
read back in MetaMask through an Ethereum JSON-RPC.

| Part | Folder | What it does |
|---|---|---|
| Relay | `relay/` | Adds the DUST fee to a proved transaction from its own wallet, signs, binds and submits it |
| Client service | `client-service/` | Builds and proves each transaction with the Passport and CFT clients, on the user's machine |
| Page | `page/` | Connects MetaMask, asks it for signatures, shows progress and balances |
| Mock UmbraDB | `mock-umbradb/` | API keys, registrations, and an Ethereum JSON-RPC that answers private-token balances |
| Passport port | `passport-port/` | A patch that moves Passport PR 188 to Compact 0.36.1 and midnight-js 5.0.1 |
| Docs | `docs/` | Runbooks |

Every service listens on 127.0.0.1 only.
