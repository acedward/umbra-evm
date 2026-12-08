# Runbook: the page with MetaMask on Midnight Preprod

This runbook starts the page and the services it needs, then walks through four stories with MetaMask:

1. Create a Passport account.
2. Deposit a shielded token into it, then send part of it.
3. Use a standard confidential token, UmbraCFT-A: register, then mint, claim and send it.
4. See the balances in MetaMask.

At the end you fill in the results table.

## What MetaMask is asked to do

MetaMask only signs. The page reads your address and asks for two wallet actions: Add Network Automatically and Watch
Tokens Automatically.
MetaMask never sends a transaction, and your address needs no ETH: the relay pays every Midnight fee.

| Request | When | What MetaMask shows |
|---|---|---|
| `eth_requestAccounts` | Connect wallet | The page asks to connect to your account |
| `personal_sign`, twice | Create account | "Midnight Passport account privacy key (v1)", the same text both times |
| `eth_signTypedData_v4`, twice | Send of a token held in the Passport account | A "Midnight Passport" request that names the recipient, the amount, the coin and the change; then one that records the change |
| `personal_sign`, once | The first Register for use | "Midnight confidential token keys", with the network and your address |
| `wallet_addEthereumChain` | Add Network Automatically | The network "Mock UmbraDB (Midnight Preprod)", chain ID 1431126610, currency UMBRA |
| `wallet_switchEthereumChain` and `wallet_watchAsset` | Watch Tokens Automatically | A switch to that network, then one request per token to add it |

## Two layouts

- **Layout a: one computer.** The services and the browser run on the same computer. It needs Docker, Node 24 and
  about 20 GB of memory for Docker: Passport's largest proofs use about 17 GiB.
- **Layout b: two computers.** The services run on a server, and the browser runs on your own computer. Your browser
  reaches the services through `ssh -L` port forwards, so every service still listens on 127.0.0.1 only.

## What you need

On the computer that runs the services:

- Docker, Node 24 or later, `git` and `curl`.
- A Passport build with its proving keys (`passport-port/README.md`; the compile takes more than an hour) and a
  UmbraCft build with its proving keys ("The UmbraCft build" in `docs/page.md`). You can also copy both folders from
  a computer that has them.
- A Midnight Preprod node's WebSocket URL. The relay submits every transaction through it.
- The relay's wallet: a Preprod wallet with DUST for the fees, and with at least 5 units of a shielded token for the
  deposit in story 2.
- Two Blockfrost project ids for Midnight Preprod, one for the relay and one for the page's host. They may be the same
  id.

On the computer that runs the browser:

- Chrome (or another browser) with MetaMask, with two accounts, called A and B here. B receives a token in story 3.
- In layout b, `ssh` access to the server.

## The settings

| Setting | Where | What it is |
|---|---|---|
| The secrets file | `SECRETS_FILE` in the config file | A file of `KEY=value` lines, mode 600. The scripts never read it; the relay, the page's host and the deposit read it themselves |
| The relay's mnemonic | In the secrets file, under the name in `RELAY_MNEMONIC_VAR` | The relay's wallet. It pays every fee and makes the deposit in story 2 |
| `RELAY_BLOCKFROST_PROJECT_ID` | In the secrets file | The relay's Blockfrost project id. The deposit uses it too |
| `PAGE_HOST_BLOCKFROST_PROJECT_ID` | In the secrets file | The page host's Blockfrost project id. It never reaches the browser |
| The relay token | `<STACK_DIR>/relay.token`, made by `stack-start.sh` | The relay answers only requests that carry it. You enter it in the page's Config |
| The ports | `PAGE_PORT`, `RELAY_PORT`, `MOCK_PORT`, `USER_PROOF_PORT`, `RELAY_PROOF_PORT` in the config file | Ports on 127.0.0.1. The browser uses the first four |

In this runbook, `<CONFIG>` is the path of your config file, and `<STACK_DIR>` and the ports are the values in it.

## Prepare once

Run these steps on the computer that runs the services.

1. Get the code:

   ```sh
   git clone <repository URL> umbra-evm
   cd umbra-evm
   ```

   The remaining commands run in the `umbra-evm` folder.

2. Install the packages:

   ```sh
   (cd relay && npm ci) && (cd mock-umbradb && npm ci) && (cd page && npm ci)
   ```

   Each `npm ci` ends with a line such as `added 512 packages`.

3. Build the page against your two builds:

   ```sh
   cd page
   npm run passport:link -- <PASSPORT_DIR>
   npm run cft:link -- <CFT_DIR>
   PAGE_DIST=<PAGE_DIST> npm run build
   cd ..
   ```

   The build ends with `✓ built in` and a time. `<PAGE_DIST>` now holds `index.html`.

4. Write the secrets file, readable only by you:

   ```sh
   (umask 077 && touch <SECRETS_FILE>)
   ```

   Open it in an editor and write three lines: `<the RELAY_MNEMONIC_VAR name>=<mnemonic>`,
   `RELAY_BLOCKFROST_PROJECT_ID=<id>` and `PAGE_HOST_BLOCKFROST_PROJECT_ID=<id>`. Check it: `ls -l <SECRETS_FILE>`
   shows `-rw-------`.

5. Give the relay a synced wallet state. Copy a synced `wallet-state.json` of the same wallet into `RELAY_STATE_DIR`.
   Without one, the first start syncs from the network's start, which takes hours.

6. Write the config file outside the repository:

   ```sh
   cp scripts/stack.conf.example <CONFIG>
   ```

   Open `<CONFIG>` and fill in every value. Its comments say what each one is.

## Start the stack

7. Start everything:

   ```sh
   scripts/stack-start.sh <CONFIG>
   ```

   You see one line per service as it starts, then `The relay's wallet is synced:` with its DUST and shielded
   address. Then the page's URL, the five values for the page's Config (step 10), and the `ssh` line for layout b. It
   takes one to three minutes. If a port is in use, the script says which one and starts nothing: change it in `<CONFIG>`.

8. Layout b only: on your own computer, forward the four ports (the start script prints this line with your ports):

   ```sh
   ssh -N -L 127.0.0.1:<PAGE_PORT>:127.0.0.1:<PAGE_PORT> -L 127.0.0.1:<RELAY_PORT>:127.0.0.1:<RELAY_PORT> -L 127.0.0.1:<MOCK_PORT>:127.0.0.1:<MOCK_PORT> -L 127.0.0.1:<USER_PROOF_PORT>:127.0.0.1:<USER_PROOF_PORT> <user>@<server>
   ```

   With the example config's ports, this is:

   ```sh
   ssh -N -L 127.0.0.1:18480:127.0.0.1:18480 -L 127.0.0.1:18481:127.0.0.1:18481 -L 127.0.0.1:18482:127.0.0.1:18482 -L 127.0.0.1:18483:127.0.0.1:18483 <user>@<server>
   ```

   It prints nothing and keeps running. In a second terminal on your computer, `curl http://127.0.0.1:<USER_PROOF_PORT>/version`
   prints `9.0.2`.

9. Open `http://127.0.0.1:<PAGE_PORT>` in the browser with MetaMask. You see "Midnight<>EVM", "Create your
   Midnight account" and, at the bottom, the Config card, closed. Under its title a line shows the network and whether
   the relay and UmbraDB are set, for example `preprod · relay not set · UmbraDB not set`.

10. Click Config to open the card (or move the focus to it and press Enter). Press Use test values. It fills four
    fields with the values the start script printed, and says "Test values filled in. Paste the relay token, then
    Save.":

    | Field | Value |
    |---|---|
    | Your proof server | `http://127.0.0.1:<USER_PROOF_PORT>` |
    | Relay | `http://127.0.0.1:<RELAY_PORT>` |
    | UmbraDB JSON-RPC | `http://127.0.0.1:<MOCK_PORT>` |
    | Midnight network | `preprod` |

    The same values serve layout b, because the `ssh` line forwards the same port numbers. Paste the relay token, the
    text in `<STACK_DIR>/relay.token`, into Relay token. To copy it on macOS: `pbcopy < <STACK_DIR>/relay.token`
    (layout a) or `ssh <user>@<server> cat <STACK_DIR>/relay.token | pbcopy` (layout b). Press Save. You see "Saved."
    The relay token is kept only for this tab: enter it again in a new tab. Leave UmbraDB indexer as it is
    (`https://preprod-umbradb.zkdojo.com`): the page saves it and calls nothing with it. The card closes again on every
    reload; its line then reads `preprod · relay set · UmbraDB set`.

## Record the starting values

11. Read the relay's wallet:

    ```sh
    curl -s -H @<STACK_DIR>/relay.auth http://127.0.0.1:<RELAY_PORT>/status
    ```

    It prints JSON. Note `balances.dust`, `addresses.shielded`, and one token type under `balances.shielded` with at
    least 5: story 2 deposits it. Write them in the results table.

12. Read each MetaMask address's ETH balance and nonce on Ethereum Mainnet. `<ETH_RPC_URL>` is any Ethereum Mainnet
    JSON-RPC URL, for example the one in MetaMask's network settings:

    ```sh
    curl -s -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","params":["<address>","latest"]}' <ETH_RPC_URL>
    curl -s -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_getTransactionCount","params":["<address>","latest"]}' <ETH_RPC_URL>
    ```

    Each prints `"result":"0x…"`. Write both results for A and for B in the ETH table.

## Story 1: create a Passport account

13. In MetaMask, select account A. In the page, press Connect wallet and approve in MetaMask. The button reads
    "Connected", and the Confidential token card appears.

14. Press Create account. MetaMask asks twice for "Midnight Passport account privacy key (v1)": sign both. The page
    shows the steps: the contract's deployment, the verifier keys (transactions 2 to 14), then the activation. It takes
    about 7 minutes and ends with "Account … deployed: 15 transactions accepted." The Your account card shows the
    account's address.

15. List the transaction ids the relay submitted:

    ```sh
    grep '"msg":"submitted"' <STACK_DIR>/relay.log
    ```

    Each line has a time `t` and a `txId`. The 15 lines since step 14 are story 1's. Read the relay's wallet again
    (step 11's command) and note `balances.dust`: the difference from step 11 is what the account's creation cost.

16. Reload the page. It connects by itself and shows the same account, with no signature and no transaction. If
    MetaMask does not answer the connect, or shares no address (it is locked), the start card stays, titled "Reconnect
    to your Midnight account", and its button reads Reconnect: this browser holds A's account. Press it: the steps card "Reconnecting to your Midnight account" ends with
    "Reconnected to account …", again with no signature and no transaction.

## Story 2: a shielded token in the account

17. Press Receive. Copy the "Passport account address" and the "Account encryption key". Press Close.

18. Deposit 5 units of the token type from step 11. The relay's wallet makes the deposit and pays its own fee:

    ```sh
    scripts/stack-deposit.sh <CONFIG> deposit <account address> <account encryption key> <token type> 5
    ```

    The first run bundles the script first. Progress lines follow; the last line is `RESULT {…}` with `txId`,
    `walletBefore` and `walletAfter` (5 lower). It takes one to two minutes. Do not start anything in the page
    meanwhile.

19. In the page, press Refresh. The balances table shows the token with Balance 5.

20. In that row, press Send. Enter amount 2, and in "to a Midnight shielded address" the relay's `addresses.shielded`
    from step 11. Press Send. MetaMask shows a "Midnight Passport" request with the recipient, the amount, the coin and
    the change: sign it. After the proof, MetaMask asks again to keep the change: sign it. The page ends with
    "Payment accepted." and Balance 3. It takes about 5 minutes.

21. Read the relay's wallet again (step 11's command). The token type's shielded balance is 3 lower than in step 11.
    The two new `submitted` lines in `relay.log` are the send and the change.

## Story 3: a confidential token

The page deploys no token. Its Confidential token card lists the network's standard tokens, which anyone may mint;
this story uses UmbraCFT-A. The page shows and takes amounts in UmbraCFT-A, with its 6 decimals: 0.1 UmbraCFT-A is
100,000 base units. The other standard token, UmbraCFT-C, has no decimals: with it, type 100000 and 2500 where this
story types 0.1 and 0.0025, and the amounts read as whole numbers. The balances table has one row per token the
account is registered for; Claim and Send on the row of a token not in use switch to that token first, with no
signature.

22. Open the Confidential token card: it is closed when the page loads. Find UmbraCFT-A's row: 6 decimals, the
    contract address `4537472bb5a76245a672aa7753bc8deab56903b380a4d9e7f7413e5af4636b5b` (shown as 453747...636b5b,
    with Copy), "not registered", and one button, Register for use.

23. Press Register for use. MetaMask asks for "Midnight confidential token keys": sign it. The page reads the token,
    then registers your token account; while it runs, the row and the card's title line show the current step. The
    page ends with "Registered for use with UmbraCFT-A: Mint tokens next." The row shows "spendable 0 · incoming 0",
    a Mint tokens button and "Your id to receive UmbraCFT-A".

24. Press Mint tokens. In the amount field on the row, enter 0.1, leave "to a token account id" empty, and press Mint.
    The page ends with "Minted 0.1 UmbraCFT-A". The token's row in the balances table shows "+ 0.1 incoming", with a
    Claim button.

25. In that row, press Claim. The page ends with "Incoming amount claimed." The row shows 0.1, and its Send button is
    enabled.

26. In MetaMask, switch to account B. If MetaMask says that B is not connected to this site, connect it. The page
    reloads, and its top right shows B's short address. Open the Confidential token card and press UmbraCFT-A's
    Register for use. Sign B's "Midnight confidential token keys". The page ends with "Registered for use with
    UmbraCFT-A: Mint tokens next." Copy the id from "Your id to receive UmbraCFT-A" on the row: it is B's token
    account id.

27. In MetaMask, switch back to account A. The page reloads with A's short address, account and token.

28. In the token's row of the balances table, press Send. Enter 0.0025 (2,500 base units) and B's token account id, and press Send. The page
    ends with "Amount sent: it waits as the recipient's incoming amount." A's row shows 0.0975.

29. Switch to account B and press Refresh. B's row shows "+ 0.0025 incoming". Switch back to account A.

## Story 4: the balances in MetaMask

30. With account A, find the card "See your balances in a EVM wallet." Open Add Network Manually: its Default RPC URL
    is `http://127.0.0.1:<MOCK_PORT>/?api-key=<key>`, shown with the key cut to its first 4 characters; its Copy
    button copies the whole URL. The same item lists the other fields of MetaMask's "Add a custom network" form.

31. Press Add Network Automatically. MetaMask shows "Mock UmbraDB (Midnight Preprod)", chain ID 1431126610, currency
    UMBRA and that RPC URL. Approve. The page ends with "Network added."

32. Press Watch Tokens Automatically. MetaMask asks to switch to the network: approve. Then it asks to add each token: the
    confidential token's symbol, UmbraCFT-A, and the symbol of the Passport account's token. Approve each. The page
    ends with "Tokens watched."

33. In MetaMask, on that network, the token list shows 0.0975 UmbraCFT-A and 3 for the Passport token: the same as
    the page's Balance column. MetaMask reads balances every 30 seconds.

34. Optional: in MetaMask, start a Send of one of these tokens. MetaMask cannot estimate the fee, because the network
    refuses `eth_estimateGas`: cancel. The network has no method that sends or signs.

35. Same wallet, fresh browser data (story 3): clear this site's data (in Chrome: the icon left of the address →
    Site settings → Delete data), and reload. Fill the Config again (step 10) and Save. The page connects to
    MetaMask by itself, because MetaMask keeps the site connected: the button reads Connected and the top right shows
    A's short address. If the button reads Connect wallet, press it. Open the Confidential token card and press
    UmbraCFT-A's Register for use. Sign the token-key request. The account is registered already, so the page submits
    nothing. "Your id to receive UmbraCFT-A" shows the same id as before, and the balances row shows 0.0975.

## Record the end values

36. Read the relay's wallet again (step 11). Write `balances.dust` in the results table: the difference from step 11
    is the DUST all the stories cost.

37. Read A's and B's ETH balance and nonce on Ethereum Mainnet again (step 12). Then read them on the mock network,
    with the RPC URL from step 30:

    ```sh
    curl -s -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","params":["<address>","latest"]}' 'http://127.0.0.1:<MOCK_PORT>/?api-key=<key>'
    curl -s -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_getTransactionCount","params":["<address>","latest"]}' 'http://127.0.0.1:<MOCK_PORT>/?api-key=<key>'
    ```

38. List every transaction id: `grep '"msg":"submitted"' <STACK_DIR>/relay.log`, plus the deposit's `txId` from
    step 18. Fill in the results table.

## Stop

39. Stop everything the start script started:

    ```sh
    scripts/stack-stop.sh <CONFIG>
    ```

    You see one line per service and container, then `stopped; logs are in <STACK_DIR>`. The relay saves its wallet
    state as it stops. In layout b, stop the `ssh` command with Ctrl-C.

40. Check: `docker ps -a --filter name=<NAME>-` lists no container. If you set `DOCKER_CONTEXT` in `<CONFIG>`, add
    `--context <DOCKER_CONTEXT>` after `docker`.

## Results

| Criterion | What to check | Transaction ids and values | Result |
|---|---|---|---|
| SC-001: one Passport account is created on Preprod from MetaMask, every transaction accepted, every fee paid by the relay | Step 14 ends with 15 transactions accepted; step 15 lists them | 15 tx ids; time of step 14; relay DUST in steps 11 and 15 | |
| SC-002: one shielded deposit and one MetaMask-approved withdrawal are accepted, and the relay wallet's balance changes by the amounts sent | Step 18's `walletAfter` is 5 lower; after step 20 the relay holds 3 fewer than in step 11 | deposit tx id; send and change tx ids; token type; relay balance in steps 11, 18 and 21 | |
| SC-003: on a standard token, one register, mint, sweep (Claim) and transfer (Send) accepted on Preprod, with keys from the same MetaMask address; the page deploys no contract other than the Passport account | Steps 22 to 29: A reads 0.0975 UmbraCFT-A (97,500 base units), B 0.0025 incoming (2,500); step 35 finds the same account id | A's register, mint, claim and send tx ids; B's register tx id; UmbraCFT-A's contract address | |
| SC-004: MetaMask on the custom network shows the same amounts as the page | Step 33 | MetaMask's two amounts; the page's two amounts | |
| SC-005: the MetaMask addresses hold no ETH and send no Ethereum transaction | The ETH table below: balance and nonce unchanged on every network | the ETH table | |

| Address | Network | Balance before | Nonce before | Balance after | Nonce after |
|---|---|---|---|---|---|
| A | Ethereum Mainnet | | | | |
| A | Mock UmbraDB | | | | |
| B | Ethereum Mainnet | | | | |
| B | Mock UmbraDB | | | | |

## If something goes wrong

- **The page shows a `docker run` line and stops.** It cannot reach your proof server. Check that Config holds
  `http://127.0.0.1:<USER_PROOF_PORT>`, and in layout b that the `ssh` command still runs.
- **An operation waits with "not synced".** The relay's wallet is still syncing. `<STACK_DIR>/relay.log` shows
  `sync progress` lines once a minute and `wallet synced` at the end.
- **An operation stops with a relay error 401.** The relay token in Config is missing or wrong (step 10).
- **The Config card has no Use test values button.** The page's host was not started by `stack-start.sh`, so it has
  no values to offer. Enter step 10's four values by hand.
- **The start script stops with an error.** It removes what it had started. Read the error and the log it names in
  `<STACK_DIR>`, fix the setting, and run it again.
- **The page was closed during an operation.** Open it again: it shows what the chain has of the transactions already
  submitted. Repeat the step.
