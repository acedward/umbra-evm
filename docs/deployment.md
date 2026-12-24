# Deployment

![The user's machine holds the EVM wallet, the page and the user's proof server; the page host, the relay and UmbraDB sit behind a TLS reverse proxy; the Midnight network has a node and an indexer](architecture.svg)

- The proof server sees each of the page's transactions with the user's private inputs: the page sends it the
  transaction with the circuit's keys and gets the proof back. The site's setting names the one the page uses until
  the user changes it in the Settings card; a user who runs their own keeps those inputs on their machine. The hosted
  page below uses Veritee's preprod proof server over plain HTTPS, which suits trying the page out, not private funds.
  It runs in a TEE, but the page does not check its attestation: its attested proxy refuses bodies over 2 MB, and a
  proof request carries the circuit's prover key (up to 1.3 GB).
- The relay is midnight-relay, its own repository and deployment, shared with other projects; its README describes
  its settings. It includes its own proof server, which proves the DUST spend that pays the fee. The relay adds that
  fee from its wallet, signs, binds and submits the transaction. The page calls it at the URL the page host gives.
- Each hosted service listens on loopback only, enforced by its configuration (`PAGE_HOST_ADDRESS`, and the relay's
  `RELAY_HOST`); on a server a TLS reverse proxy gives each its public address.
- The page host accepts only a `Host` header that names its loopback address or `localhost` with its port, or the
  host of `PAGE_HOST_PUBLIC_ORIGIN`. Its indexer, UmbraDB and TEE routes take only requests with no `Origin` or the
  page's own: `http://<that Host>`, or on the public name exactly `PAGE_HOST_PUBLIC_ORIGIN`. A reverse proxy in front
  of it passes the public `Host` (nginx: `proxy_set_header Host $host`) and the browser's `Origin` unchanged. The relay answers the origins in its `RELAY_CORS_ORIGINS`, which must list the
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
- UmbraDB is required: the page host does not start without one. It either forwards UmbraDB's holdings, wallet and
  chain routes to `PAGE_HOST_UMBRADB_URL`, which nothing attests, or relays to an UmbraDB in a Veritee TEE named by
  `PAGE_HOST_TEE_*`, whose attestation the page verifies before it sends a key; the stack sets these from
  `UMBRADB_URL` or `UMBRADB_TEE_*`. UmbraDB reads the chain itself: the page sends it viewing keys, never amounts.
  MetaMask calls UmbraDB's RPC URL directly, so UmbraDB's public address must be one the browser reaches.
- The page's own chain reads go to UmbraDB as well: whether a contract exists and where it was deployed
  (`/contracts/deploy`), and the coins the Passport account holds, with their Merkle indexes and whether they are
  spent (`/contracts/states`, `/chain/blocks`). Blockfrost serves only midnight-js's contract-state reads and
  subscriptions. An UmbraDB in a TEE must admit those three routes in its proxy allowlist (`proxy_allowed_paths`).
- `docs/runbook.md` runs every hosted service on one machine on 127.0.0.1, with no reverse proxy: the browser on the
  same machine (layout a) or through `ssh -L` forwards (layout b).

## Hosting the page at preprod.evm-demo.umbradb.com

The page runs on the UmbraDB host (`ssh umbradb`) beside the relay, as the systemd unit `umbra-evm-page`, user
`umbra-evm-page`, on 127.0.0.1:18490 behind nginx. It uses the relay at `https://relay.umbradb.com` (preprod, no
token, and its CORS origins already allow `https://preprod.evm-demo.umbradb.com`), Veritee's preprod proof server
`https://api.proofserver.wastedp.io`, the preprod UmbraDB in a TEE, and Blockfrost for preprod (the public
preprod indexer is gone). Midnight's public preprod proof server (`https://proof-server.preprod.midnight.network`) does
not work for the page: its firewall answers any request body over about 8 KB with a bare 403, so every `/check` and
`/prove` that carries a circuit's keys fails. The relay can use it only because its DUST proof needs no keys sent.

`scripts/page-deploy.sh` ships and restarts it; `status`, `logs` and `rollback` work as the relay's `deploy.sh`'s do.
It builds the page against the linked Passport and UmbraCft builds and ships, under `/mnt/data/umbra-evm-page/app/`,
the built page (`dist/`), the host's code (`host/src/`, which has no dependencies to install) and the two builds'
circuit files (`passport/`, `cft/`):

```sh
PASSPORT_DIR=<PASSPORT_DIR> CFT_DIR=<CFT_DIR> scripts/page-deploy.sh
```

### Once, on the host

The files below are indented here only because they sit in a numbered list: write them without the indent.

1. DNS: an `A` record `preprod.evm-demo.umbradb.com` → `35.246.19.73`, the address `relay.umbradb.com` has (it has no
   `AAAA`).

2. The user and the folders (Node 24 or later is already at `/opt/node/bin/node`, for the relay):

   ```sh
   sudo useradd --system --home-dir /mnt/data/umbra-evm-page --shell /usr/sbin/nologin umbra-evm-page
   sudo install -d -o umbra-evm-page -g umbra-evm-page /mnt/data/umbra-evm-page
   sudo install -d -o "$USER" /mnt/data/umbra-evm-page-stage
   sudo install -d -m 755 /etc/umbra-evm-page
   ```

3. The settings, `/etc/umbra-evm-page/page.env` (mode 644):

   ```sh
   PAGE_HOST_ADDRESS=127.0.0.1
   PAGE_HOST_PORT=18490
   PAGE_HOST_PUBLIC_ORIGIN=https://preprod.evm-demo.umbradb.com
   PASSPORT_DIR=/mnt/data/umbra-evm-page/app/passport
   CFT_DIR=/mnt/data/umbra-evm-page/app/cft
   PAGE_HOST_INDEXER_HTTP=https://midnight-preprod.blockfrost.io/api/v0
   PAGE_HOST_NETWORK=preprod
   PAGE_HOST_RELAY=https://relay.umbradb.com
   PAGE_HOST_PROOF_SERVER=https://api.proofserver.wastedp.io
   PAGE_HOST_TEE_ATTESTATION_URL=https://attestation.preprod.umbradb-tee.zkdojo.com
   PAGE_HOST_TEE_WARDEN_URL=https://staging.warden.wastedp.io
   PAGE_HOST_TEE_APPLICATION_ID=dc9abfe42f01b35fec8c6ec6a551332553b6fff773f2b97f989d953939fcd5e6
   PAGE_HOST_TEE_REGISTRATION_ID=staging:f3d03b2eaa92d150d4522ceda6c27b20e814caa8c98f750231b47eed2a79ce39
   ```

   A new TEE deployment has a new registration id: change it here and restart. It is written as veritee.io keys it
   (`staging:` for the staging registry), and [veritee.io](https://veritee.io/#explorer/reg/staging:f3d03b2eaa92d150d4522ceda6c27b20e814caa8c98f750231b47eed2a79ce39) shows it.

4. The secret, `/etc/umbra-evm-page/secrets.env`, readable by root alone (systemd reads it before it drops to the
   service user): `sudo chown root:root /etc/umbra-evm-page/secrets.env && sudo chmod 600 /etc/umbra-evm-page/secrets.env`.

   ```sh
   PAGE_HOST_BLOCKFROST_PROJECT_ID=<a preprod Blockfrost project id>
   ```

5. The unit, `/etc/systemd/system/umbra-evm-page.service`:

   ```ini
   [Unit]
   Description=umbra-evm page host (preprod.evm-demo.umbradb.com)
   After=network-online.target
   Wants=network-online.target

   [Service]
   User=umbra-evm-page
   Group=umbra-evm-page
   WorkingDirectory=/mnt/data/umbra-evm-page/app
   EnvironmentFile=/etc/umbra-evm-page/page.env
   EnvironmentFile=/etc/umbra-evm-page/secrets.env
   ExecStart=/opt/node/bin/node --disable-warning=ExperimentalWarning host/src/main.ts
   Restart=on-failure
   RestartSec=5
   NoNewPrivileges=true
   ProtectSystem=strict
   ProtectHome=true
   PrivateTmp=true

   [Install]
   WantedBy=multi-user.target
   ```

   ```sh
   sudo systemctl daemon-reload && sudo systemctl enable umbra-evm-page
   ```

   The first `scripts/page-deploy.sh` starts it.

6. nginx: `/etc/nginx/sites-available/preprod.evm-demo.umbradb.com`, linked into `sites-enabled/`, hand-made like the
   relay's site, with its certificate from certbot's webroot (`/var/www/certbot`; renewal already reloads nginx). It
   starts as the plain-http server alone, which answers certbot's challenge and sends everything else to https:

   ```nginx
   server {
       listen 80; listen [::]:80;
       server_name preprod.evm-demo.umbradb.com;
       location /.well-known/acme-challenge/ { root /var/www/certbot; }
       location / { return 301 https://$host$request_uri; }
   }
   ```

   Once the DNS record of step 1 resolves, get the certificate, then add the https server to the same file and
   reload (`sudo nginx -t && sudo systemctl reload nginx`):

   ```sh
   sudo certbot certonly --webroot -w /var/www/certbot -d preprod.evm-demo.umbradb.com
   ```

   ```nginx
   server {
       listen 443 ssl; listen [::]:443 ssl; http2 on;
       server_name preprod.evm-demo.umbradb.com;
       ssl_certificate /etc/letsencrypt/live/preprod.evm-demo.umbradb.com/fullchain.pem;
       ssl_certificate_key /etc/letsencrypt/live/preprod.evm-demo.umbradb.com/privkey.pem;

       location / {
           proxy_pass http://127.0.0.1:18490;
           proxy_http_version 1.1;
           proxy_set_header Host $host;                       # the host answers only preprod.evm-demo.umbradb.com
           proxy_set_header Upgrade $http_upgrade;            # /indexer/ws
           proxy_set_header Connection $umbradb_connection_upgrade;  # the map in the umbradb-api site
           proxy_read_timeout 1h;                             # the indexer subscription stays open
           proxy_max_temp_file_size 0;                        # stream circuit keys (up to 1.2 GB), do not spool them
       }
   }
   ```

Check it: `scripts/page-deploy.sh status` shows the network, relay, proof server and TEE registration the page gets;
open `https://preprod.evm-demo.umbradb.com`, and in the EVM wallet card press Verify UmbraDB before sharing anything.

The page was first served at `evm-demo.umbradb.com`. That name's nginx site now answers every request, on http and
https, with a 301 to the same path on `preprod.evm-demo.umbradb.com`; its certificate stays so that https links still
redirect. A browser keeps the page's accounts per origin, so an account made on the old name is restored on the new
one by its address, with one signature.
