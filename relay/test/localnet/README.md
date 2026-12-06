# Local Midnight network for the relay tests

`docker-compose.yml` starts a local Midnight network: one node, one indexer and one proof server. It is the localnet
of Passport pull request 188 (`midnightntwrk/passport` at `c20d05d`, `contract/infra/`), with the same images and the
same node preset, so a Passport account deploys on it as in Passport's own tests.

| Service | Image | Address on the host |
|---|---|---|
| Node | `midnightntwrk/midnight-node:2.1.0-rc.4` | `ws://127.0.0.1:$AA00083_NODE_PORT` (JSON-RPC over HTTP on the same port) |
| Indexer | `ghcr.io/midnightntwrk/indexer-standalone:4.4.0-rc.6-b5e6c809` | `http://127.0.0.1:$AA00083_INDEXER_PORT/api/v4/graphql` (WebSocket: `ws://…/api/v4/graphql/ws`) |
| Proof server | `midnightntwrk/proof-server:9.0.0-rc.8` | `http://127.0.0.1:$AA00083_PROOF_PORT` |

Each image is pinned by digest in the compose file. The network id is `undeployed`. The node runs the `dev` preset:
runtime `midnight` spec version 2001000, transaction version 4, a block about every 6 seconds. The indexer serves
finalized blocks only, so its height follows the node's finalized head, a few blocks behind the best block.

## How it differs from Passport's compose file

- A bridge network, and each port is published on 127.0.0.1 only, on a port you choose. Passport's file uses the
  host network and fixed ports (9944, 8088, 6300).
- Node and indexer data are bind mounts into a directory you create, and both containers run as your user. You can
  then delete the data without root. The indexer's health marker directory is a tmpfs, because the image lets only
  its own user write there.
- The node reports healthy once block 1 exists, not when its RPC first answers. An indexer started at genesis exits
  with `Cannot construct OnlineClientAtBlock: block number 1 not found`.
- The proof server is limited to 20 GB of memory. A Passport proof can use 14 to 17 GiB.

## Run

On pop-os, Docker Desktop's context is empty: use `docker --context default`. Choose three free ports above 10000.

```sh
DATA=/media/eddie/mn-nvme/00083-passport-cft-dapp/localnet   # node and indexer data; not on the root disk
mkdir -p "$DATA/node" "$DATA/indexer"                         # the compose file refuses to create them
( umask 077; cat > "$DATA/run.env" <<EOF
AA00083_UID=$(id -u)
AA00083_GID=$(id -g)
AA00083_DATA_DIR=$DATA
AA00083_NODE_PORT=<free port>
AA00083_INDEXER_PORT=<free port>
AA00083_PROOF_PORT=<free port>
AA00083_USER_PROOF_PORT=<free port>
AA00083_STOCK_PROOF_PORT=<free port>
AA00083_INDEXER_SECRET=$(openssl rand -hex 32)
EOF
)
docker --context default compose --env-file "$DATA/run.env" -f relay/test/localnet/docker-compose.yml up -d --wait
```

The compose project is `aa00083-p1`. From empty directories, `up --wait` returns in about 20 seconds.

### Proof servers for the relay tests

The relay's suites need two more proof servers beside the base file's, which is the relay's own. Each overlay adds
one, with its own port in `run.env`:

| File | Service | Image | Port variable |
|---|---|---|---|
| `docker-compose.user-prover.yml` | `proof-server-user`: the user's proof server, which proves the contract circuits | `9.0.0-rc.8` (Passport's), or `AA00083_USER_PROOF_IMAGE` | `AA00083_USER_PROOF_PORT` |
| `docker-compose.stock-prover.yml` | `proof-server-stock`: the current stock release | `midnightntwrk/proof-server:9.0.2` | `AA00083_STOCK_PROOF_PORT` |

```sh
docker --context default compose --env-file "$DATA/run.env" -f relay/test/localnet/docker-compose.yml \
  -f relay/test/localnet/docker-compose.user-prover.yml -f relay/test/localnet/docker-compose.stock-prover.yml up -d --wait
```

Name the same files for `down`.

Check that the network works: the node's best block number grows, and the indexer's block at the node's finalized
height has the node's finalized hash.

```sh
curl -s -H 'Content-Type: application/json' \
  -d '{"id":1,"jsonrpc":"2.0","method":"chain_getFinalizedHead","params":[]}' http://127.0.0.1:<node port>
curl -s -H 'Content-Type: application/json' \
  -d '{"query":"{ block { height hash protocolVersion } }"}' http://127.0.0.1:<indexer port>/api/v4/graphql
```

Passport's localnet tests set `WALLET_SEED` to
`0000000000000000000000000000000000000000000000000000000000000001`.

## Stop

```sh
docker --context default compose --env-file "$DATA/run.env" -f relay/test/localnet/docker-compose.yml \
  -f relay/test/localnet/docker-compose.user-prover.yml -f relay/test/localnet/docker-compose.stock-prover.yml down
docker --context default ps -a --filter label=com.docker.compose.project=aa00083-p1   # prints only the header
```

`down` removes the containers and the network. The chain stays in `$DATA`; delete that directory for a new chain.
Never reuse an indexer directory with a different node directory: the indexer would hold another chain's blocks.
