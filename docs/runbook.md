# Runbook: the page with MetaMask on Midnight Preprod

This runbook starts the page and the services it needs next to a running relay, then walks through four stories with
MetaMask:

1. Create a Passport account.
2. Deposit a shielded token into it, then send part of it.
3. Use a standard confidential token, UmbraCFT-A: register, then mint, claim and send it.
4. See the balances in MetaMask.

At the end you fill in the results table.

## What MetaMask is asked to do

MetaMask only signs. The page reads your address and asks for one wallet action, Add to MetaMask, which adds
UmbraDB's network and watches your tokens.
MetaMask never sends a transaction, and your address needs no ETH: the relay pays every Midnight fee.

| Request | When | What MetaMask shows |
|---|---|---|
| `eth_requestAccounts` | Connect wallet | The page asks to connect to your account |
| `personal_sign`, twice | Create account | "Midnight Passport account privacy key (v1)", the same text both times |
| `eth_signTypedData_v4`, twice | Send of a token held in the Passport account | A "Midnight Passport" request that names the recipient, the amount, the coin and the change; then one that records the change |
| `personal_sign`, once | The first Register for use | "Midnight confidential token keys", with the network and your address |
| `wallet_addEthereumChain` | Add to MetaMask, when MetaMask has not been given the session's RPC URL yet | The network UmbraDB answers for your session: its name, chain ID, currency and RPC URL |
| `wallet_switchEthereumChain` and `wallet_watchAsset` | Add to MetaMask | A switch to that network, then one request per token to add it |

## Two layouts

- **Layout a: one computer.** The services and the browser run on the same computer. It needs Docker, Node 24 and
  about 20 GB of memory for Docker: Passport's largest proofs use about 17 GiB.
- **Layout b: two computers.** The services run on a server, and the browser runs on your own computer. Your browser
  reaches the page's host and the proof server through `ssh -L` port forwards, so both still listen on 127.0.0.1 only.

In both layouts the relay is not started here: it is a running midnight-relay, deployed on its own, that the browser
calls at `RELAY_URL`.

## What you need

On the computer that runs the services:

- Docker, Node 24 or later, `git` and `curl`.
- A Passport build with its proving keys (`passport-port/README.md`; the compile takes more than an hour) and a
  UmbraCft build with its proving keys ("The UmbraCft build" in `docs/page.md`). You can also copy both folders from
  a computer that has them.
- A running midnight-relay on Preprod, at an https (or http) URL the browser reaches: synced, with DUST for the fees,
  without `RELAY_TOKEN`, and with `http://127.0.0.1:<PAGE_PORT>` in its `RELAY_CORS_ORIGINS`. It pays every fee.
  `stack-start.sh` checks all of this before it starts anything.
- The deposit wallet, for story 2: a Preprod wallet with DUST for its own fee and at least 5 units of a shielded token.
  It is not the relay's wallet.
- A Midnight Preprod node's WebSocket URL. The deposit submits through it.
- A Blockfrost project id for Midnight Preprod, for the page's host. The deposit uses it too.
- An UmbraDB synced on Preprod: an attested one in a Veritee TEE (the preprod deployment in the `UMBRADB_TEE_*`
  comment of `scripts/stack.conf.example`), or the base URL of one you run. The page reads its accounts' coins from it,
  and story 4 shows them in MetaMask through it. `stack-start.sh` refuses to start without one.

On the computer that runs the browser:

- Chrome (or another browser) with MetaMask, with two accounts, called A and B here. B receives a token in story 3.
- In layout b, `ssh` access to the server.

## The settings

| Setting | Where | What it is |
|---|---|---|
| The secrets file | `SECRETS_FILE` in the config file | A file of `KEY=value` lines, mode 600. The scripts never read it; the page's host and the deposit read it themselves |
| `PAGE_HOST_BLOCKFROST_PROJECT_ID` | In the secrets file | The page host's Blockfrost project id. It never reaches the browser. The deposit uses it too |
| The deposit wallet's mnemonic | In the secrets file, under the name in `DEPOSIT_MNEMONIC_VAR` | The wallet that makes the deposit in story 2 and pays its own fee |
| The relay | `RELAY_URL` in the config file | The running midnight-relay that pays every fee of the page's transactions |
| The UmbraDB | `UMBRADB_TEE_ATTESTATION_URL`, `UMBRADB_TEE_WARDEN_URL`, `UMBRADB_TEE_APPLICATION_ID`, `UMBRADB_TEE_REGISTRATION_ID`, or `UMBRADB_URL`, in the config file | Required, one or the other. The UmbraDB the page reads its accounts' coins from, and story 4's: one in a TEE, whose attestation the page verifies, or one the page's host forwards to, which nothing attests |
| The ports | `PAGE_PORT`, `USER_PROOF_PORT` in the config file | Ports on 127.0.0.1. The browser uses both |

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
   (cd page && npm ci)
   ```

   It ends with a line such as `added 512 packages`.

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

   Open it in an editor and write two lines: `PAGE_HOST_BLOCKFROST_PROJECT_ID=<id>` and
   `<the DEPOSIT_MNEMONIC_VAR name>=<the deposit wallet's mnemonic>`. Check it: `ls -l <SECRETS_FILE>` shows
   `-rw-------`.

5. Optional: give the deposit wallet a synced state. Set `DEPOSIT_START_STATE` in the config to a synced
   `wallet-state.json` of the deposit wallet (midnight-relay's format). Without one, the first deposit command syncs
   from the network's start, which takes hours.

6. Write the config file outside the repository:

   ```sh
   cp scripts/stack.conf.example <CONFIG>
   ```

   Open `<CONFIG>` and fill in every value. Its comments say what each one is. For story 4, set the four
   `UMBRADB_TEE_*` values or `UMBRADB_URL`, not both. The TEE values in the file's comment are the umbradb-preview
   deployment, which follows Midnight Preview: use them with `NETWORK_ID=preview` and Preview's node and indexer.

## Start the stack

7. Start everything:

   ```sh
   scripts/stack-start.sh <CONFIG>
   ```

   First it checks the relay: "the relay at <RELAY_URL> answers, on preprod, and allows http://127.0.0.1:<PAGE_PORT>".
   Then you see one line per service as it starts, then `The relay's wallet is synced:` with its DUST and shielded
   address. Then the page's URL, "The page uses this stack's proof server, the relay at <RELAY_URL> and preprod: there
   is nothing to enter.", a line that names the UmbraDB, and the `ssh` line for layout b. It takes about a minute. If a port is in use, or the relay does not
   answer, is on another network, requires a token or does not allow the page's origin, the script says so and starts
   nothing: change `<CONFIG>`, or the relay's settings.

8. Layout b only: on your own computer, forward the two ports (the start script prints this line with your ports).
   The browser reaches the relay itself:

   ```sh
   ssh -N -L 127.0.0.1:<PAGE_PORT>:127.0.0.1:<PAGE_PORT> -L 127.0.0.1:<USER_PROOF_PORT>:127.0.0.1:<USER_PROOF_PORT> <user>@<server>
   ```

   With the example config's ports, this is:

   ```sh
   ssh -N -L 127.0.0.1:18480:127.0.0.1:18480 -L 127.0.0.1:18483:127.0.0.1:18483 <user>@<server>
   ```

   It prints nothing and keeps running. In a second terminal on your computer, `curl http://127.0.0.1:<USER_PROOF_PORT>/version`
   prints `9.0.2`. The page reaches UmbraDB through the page's host, but MetaMask calls UmbraDB's RPC URL itself: an
   UmbraDB in a TEE answers on its public https address, while an `UMBRADB_URL` on the server's 127.0.0.1 needs its
   port forwarded too.

9. Open `http://127.0.0.1:<PAGE_PORT>` in the browser with MetaMask. You see "Midnight<>EVM", "Create your
   Midnight account" and, at the bottom, the Settings card, closed. Under its title a line shows the network and whose
   settings are in use: `preprod · this site's settings`.

10. Click Settings to open the card (or move the focus to it and press Enter). It says "This site sets these for
    you." Its three fields hold the stack's values, from the page's host:

    | Field | Value |
    |---|---|
    | Your proof server | `http://127.0.0.1:<USER_PROOF_PORT>` |
    | Relay | `<RELAY_URL>` |
    | Midnight network | `preprod` |

    The same values serve layout b, because the `ssh` line forwards the same port numbers and the browser reaches the
    relay itself. There is nothing to enter
    or save. A value you change and Save is kept in this browser, and the line then reads `preprod · your own
    settings`; Use this site's settings forgets it. The card closes again on every reload.

## Record the starting values

11. Read the relay's wallet and the deposit wallet:

    ```sh
    curl -s <RELAY_URL>/status
    scripts/stack-deposit.sh <CONFIG> balance
    ```

    The first prints the relay's JSON: note `balances.dust`. If other pages use the same relay, its DUST also changes
    with their transactions. The second bundles the deposit script on its first run, then prints a `RESULT {…}` line
    with the deposit wallet's shielded address and balances: note the address, and one token type with at least 5.
    Story 2 deposits it. Write them in the results table.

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

15. List the transaction ids, before anything reloads the page: the Activity log starts empty on every load. In the
    page's Activity log, each `relay` row `POST <relay host>/submit` is one transaction; open it, and its last line,
    after `→`, holds its `txId`. The 15 since step 14 are story 1's. Read the relay's wallet again (step 11's `curl`)
    and note `balances.dust`: the difference from step 11 is what the account's creation cost, when no other page used
    the relay meanwhile.

16. Reload the page. It connects by itself and shows the same account, with no signature and no transaction. If
    MetaMask does not answer the connect, or shares no address (it is locked), the start card stays, titled "Reconnect
    to your Midnight account", and its button reads Reconnect: this browser holds A's account. Press it: the steps card "Reconnecting to your Midnight account" ends with
    "Reconnected to account …", again with no signature and no transaction.

## Story 2: a shielded token in the account

17. Press Receive. Copy the "Passport account address" and the "Account encryption key". Press Close.

18. Deposit 5 units of the token type from step 11. The deposit wallet makes the deposit and pays its own fee:

    ```sh
    scripts/stack-deposit.sh <CONFIG> deposit <account address> <account encryption key> <token type> 5
    ```

    The first run bundles the script first. Progress lines follow; the last line is `RESULT {…}` with `txId`,
    `walletBefore` and `walletAfter` (5 lower). It takes one to two minutes. Do not start anything in the page
    meanwhile.

19. In the page, press Refresh. The balances table shows the token with Balance 5.

20. In that row, press Send. Enter amount 2, and in "to a Midnight shielded address" the deposit wallet's shielded
    address from step 11. Press Send. MetaMask shows a "Midnight Passport" request with the recipient, the amount, the coin and
    the change: sign it. After the proof, MetaMask asks again to keep the change: sign it. The page ends with
    "Payment accepted." and Balance 3. It takes about 5 minutes.

21. Read the deposit wallet again (`scripts/stack-deposit.sh <CONFIG> balance`). The token type's shielded balance is
    3 lower than in step 11. The two new `POST <relay host>/submit` rows in the Activity log are the send and the
    change: note their `txId`s.

## Story 3: a confidential token

The page deploys no token. Its Confidential token card lists the network's standard tokens, which anyone may mint;
this story uses UmbraCFT-A. The page shows and takes amounts in UmbraCFT-A, with its 6 decimals: 0.1 UmbraCFT-A is
100,000 base units. The other standard token, UmbraCFT-C, has no decimals: with it, type 100000 and 2500 where this
story types 0.1 and 0.0025, and the amounts read as whole numbers. The balances table has one row per token the
account is registered for; Claim and Send on the row of a token not in use switch to that token first, with no
signature. A switch of MetaMask account (steps 26, 27 and 29) reloads the page and empties its Activity log: before
each, note the `txId`s of the steps before it, as in step 15.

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

This story uses the UmbraDB in `<CONFIG>`: the four `UMBRADB_TEE_*` values or `UMBRADB_URL`. The card has three
numbered steps, each its own button; only the card's step 2 sends UmbraDB a key.

30. With account A, find the card "See your private balances in MetaMask". The card's step 1, "Check what UmbraDB is
    running", has the button Verify UmbraDB; Share viewing keys is disabled until it is done. Press Verify UmbraDB.

    - With `UMBRADB_TEE_*`: the steps card "Verify UmbraDB" shows each phase of the attestation check, with "nothing
      of yours is sent", and ends with "UmbraDB verified: see what it runs in step 1." The card's step 1 lists
      Hardware ("AMD SEV-SNP · N of N checks passed in this page"), Registration (the same id as
      `UMBRADB_TEE_REGISTRATION_ID`, without `staging:`, with Copy and a veritee.io link that opens its registry entry), Software ("matches the registration", checked by the Warden), App
      disk (the dm-verity root hash, with Copy) and Channel ("encrypted to the enclave's key").
    - With `UMBRADB_URL`: the page ends with "This UmbraDB is not attested." The card's step 1 says that this site's
      server forwards to `UMBRADB_URL`, and nothing proves what software runs there.

31. Press Share viewing keys. The page opens an UmbraDB session with the Passport account's inbox key and
    UmbraCFT-A's viewing key: over the attested channel with a TEE, through the page's host otherwise. It ends with
    "Viewing keys shared. Next: Add to MetaMask." The card's step 2 reads "Shared: UmbraDB reads … for this wallet."

32. Press Add to MetaMask. The page reuses the session and sends no key. MetaMask asks to add the network UmbraDB
    answered, with its name, chain ID, currency and RPC URL: approve. Then it asks to switch to that network: approve.
    Then it asks to add each token: the confidential token, UmbraCFT-A, and the Passport account's token, under the
    symbols UmbraDB gives. Approve each. The page ends with "Your private balances are in MetaMask." Open "Add them by
    hand instead": its Default RPC URL is `<UmbraDB's public URL>/evm-rpc/rpc/<session token>`, shown with the token
    cut to its first 4 characters; its Copy button copies the whole URL. Copy it for step 37. The same item lists the
    other fields of MetaMask's "Add a custom network" form and each token's Custom token fields.

33. In MetaMask, on that network, the token list shows 0.0975 UmbraCFT-A and 3 for the Passport token: the same as
    the page's Balance column. Press Compare UmbraDB with this page: the page reads the same accounts from the chain
    and from UmbraDB, and each row's Result reads `match`.

34. Reload the page. The card's step 1 shows as not done, and Share viewing keys is disabled until you press Verify
    UmbraDB. Add to MetaMask is enabled: it works with the session this browser keeps, and sends only the session
    token.

35. Same wallet, fresh browser data (story 3): clear this site's data (in Chrome: the icon left of the address →
    Site settings → Delete data), and reload. The Settings line reads `preprod · this site's settings`. The page
    connects to MetaMask by itself, because MetaMask keeps the site connected: the button reads Connected and the top
    right shows A's short address. If the button reads Connect wallet, press it. Open the Confidential token card and
    press UmbraCFT-A's Register for use. Sign the token-key request. The account is registered already, so the page
    submits nothing. "Your id to receive UmbraCFT-A" shows the same id as before, and the balances row shows 0.0975.

## Record the end values

36. Read the relay's wallet again (step 11's `curl`). Write `balances.dust` in the results table: the difference from
    step 11 is the DUST all the stories cost, when no other page used the relay meanwhile.

37. Read A's and B's ETH balance and nonce on Ethereum Mainnet again (step 12). With an UmbraDB (story 4), read them
    on UmbraDB's network too, with the RPC URL copied in step 32:

    ```sh
    curl -s -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","params":["<address>","latest"]}' '<RPC URL>'
    curl -s -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_getTransactionCount","params":["<address>","latest"]}' '<RPC URL>'
    ```

    The RPC URL names your session; do not paste it anywhere else.

38. Collect every transaction id: the ones you noted from the Activity log in each story, plus the deposit's `txId`
    from step 18. Fill in the results table.

## Stop

39. Stop everything the start script started:

    ```sh
    scripts/stack-stop.sh <CONFIG>
    ```

    You see one line per service and container, then `stopped; logs are in <STACK_DIR>`. The relay is not the
    stack's: it keeps running. In layout b, stop the `ssh` command with Ctrl-C.

40. Check: `docker ps -a --filter name=<NAME>-` lists no container. If you set `DOCKER_CONTEXT` in `<CONFIG>`, add
    `--context <DOCKER_CONTEXT>` after `docker`.

## Results

| Criterion | What to check | Transaction ids and values | Result |
|---|---|---|---|
| SC-001: one Passport account is created on Preprod from MetaMask, every transaction accepted, every fee paid by the relay | Step 14 ends with 15 transactions accepted; step 15 lists them | 15 tx ids; time of step 14; relay DUST in steps 11 and 15 | |
| SC-002: one shielded deposit and one MetaMask-approved withdrawal are accepted, and the depositing wallet's balance changes by the amounts sent | Step 18's `walletAfter` is 5 lower; after step 20 the deposit wallet holds 3 fewer than in step 11 | deposit tx id; send and change tx ids; token type; deposit wallet balance in steps 11, 18 and 21 | |
| SC-003: on a standard token, one register, mint, sweep (Claim) and transfer (Send) accepted on Preprod, with keys from the same MetaMask address; the page deploys no contract other than the Passport account | Steps 22 to 29: A reads 0.0975 UmbraCFT-A (97,500 base units), B 0.0025 incoming (2,500); step 35 finds the same account id | A's register, mint, claim and send tx ids; B's register tx id; UmbraCFT-A's contract address | |
| SC-004: MetaMask on UmbraDB's network shows the same amounts as the page | Steps 30 and 33: the card's step 1 shows what UmbraDB runs before any key is sent; MetaMask and Compare UmbraDB with this page agree with the page | MetaMask's two amounts; the page's two amounts; the registration id and app disk from step 30 (with a TEE) | |
| SC-005: the MetaMask addresses hold no ETH and send no Ethereum transaction | The ETH table below: balance and nonce unchanged on every network | the ETH table | |

| Address | Network | Balance before | Nonce before | Balance after | Nonce after |
|---|---|---|---|---|---|
| A | Ethereum Mainnet | | | | |
| A | UmbraDB's network | | | | |
| B | Ethereum Mainnet | | | | |
| B | UmbraDB's network | | | | |

## If something goes wrong

- **The page shows a `docker run` line and stops.** It cannot reach your proof server. Check that Settings holds
  `http://127.0.0.1:<USER_PROOF_PORT>`, and in layout b that the `ssh` command still runs.
- **An operation waits with "not synced".** The relay's wallet is still syncing: `curl -s <RELAY_URL>/status` shows
  `"synced":false`. Its operator's log shows the progress.
- **The relay's calls fail in the Activity log with a network or CORS error.** The browser cannot reach `<RELAY_URL>`,
  or the relay does not list the page's origin in `RELAY_CORS_ORIGINS`. Open the page at
  `http://127.0.0.1:<PAGE_PORT>`, the origin `stack-start.sh` checked.
- **The Settings line says "no relay", or Settings holds `http://localhost:6300`.** The page's host was not started
  by `stack-start.sh`, or it runs without `PAGE_HOST_RELAY` and `PAGE_HOST_PROOF_SERVER`, so it gives the page no
  site settings. Start the stack with the script, or enter step 10's three values and Save.
- **The Settings line says "your own settings".** This browser keeps values saved earlier. Open Settings and press
  Use this site's settings.
- **The start script says `<CONFIG>` sets no UmbraDB.** Set the `UMBRADB_TEE_*` values or `UMBRADB_URL`, then start
  the stack again.
- **Restore or Register for use says there is no contract at an address that has one.** UmbraDB reads finalized
  blocks only: a contract deployed in the last few blocks is not known yet. Wait a minute and try again. With an
  UmbraDB in a TEE, a refusal naming the proxy allowlist means its deployment does not admit the page's chain reads
  (`/contracts/deploy`, `/contracts/states`, `/chain/blocks`).
- **Share viewing keys is disabled.** The EVM wallet card's step 1 is not done in this page load: press Verify
  UmbraDB (step 30), again after each reload.
- **The start script stops with an error.** It removes what it had started. Read the error and the log it names in
  `<STACK_DIR>`, fix the setting, and run it again.
- **The page was closed during an operation.** Open it again: it shows what the chain has of the transactions already
  submitted. Repeat the step.
