# Local Midnight network for the relay tests

`docker-compose.yml` starts a local Midnight network: one node, one indexer and one proof server. The node is the
release Midnight Preprod runs (2.1.101) with its `dev` preset; the indexer is the release that supports it.

| Service | Image | Address on the host |
|---|---|---|
| Node | `midnightntwrk/midnight-node:2.1.101` | `ws://127.0.0.1:$AA00083_NODE_PORT` (JSON-RPC over HTTP on the same port) |
| Indexer | `midnightntwrk/indexer-standalone:4.4.101` | `http://127.0.0.1:$AA00083_INDEXER_PORT/api/v4/graphql` (WebSocket: `ws://…/api/v4/graphql/ws`) |
| Proof server | `midnightntwrk/proof-server:9.0.2` | `http://127.0.0.1:$AA00083_PROOF_PORT` |

Each image is pinned by digest in the compose file. The network id is `undeployed`. The node runs runtime `midnight`
spec version 2001100 from genesis, transaction version 4, a block about every 6 seconds. The indexer serves finalized
blocks only, so its height follows the node's finalized head, a few blocks behind the best block.

## Set up for a shared host

- A bridge network, and each port is published on 127.0.0.1 only, on a port you choose.
- The node's p2p stays inside its container. The compose file gives the dev preset's arguments in full (arguments in
  `command:` replace the preset's list) without `--prometheus-external`, plus `--listen-addr /ip4/127.0.0.1/tcp/30333`
  and `--no-mdns`. The node has no bootnodes, and neither its p2p port nor its metrics port is published, so it never
  meets another network's peers.
- Every container has restart policy `no`: none of them comes back by itself after a host reboot, where it could take
  a port another service needs. Bring the stack down when the tests end.
- Node and indexer data are bind mounts into a directory you create, and both containers run as your user. You can
  then delete the data without root. The indexer's health marker directory is a tmpfs, because the image lets only
  its own user write there.
- The node reports healthy once block 1 exists, not when its RPC first answers. An indexer started at genesis exits
  with `Cannot construct OnlineClientAtBlock: block number 1 not found`.
- Each proof server is limited to 6 CPUs and 20 GB of memory. A Passport proof can use 14 to 17 GiB.

On pop-os, the host ports the Midnight Preprod node uses are never published here: `127.0.0.1:36034`,
`127.0.0.1:43670`, `30334` and `192.168.100.82:9944`/`:9945`. Choose other free ports above 10000.

## Run

On pop-os, Docker Desktop's context is empty: use `docker --context default`. Choose four free ports above 10000.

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
AA00083_INDEXER_SECRET=$(openssl rand -hex 32)
EOF
)
docker --context default compose --env-file "$DATA/run.env" -f relay/test/localnet/docker-compose.yml \
  -f relay/test/localnet/docker-compose.user-prover.yml up -d --wait
```

The compose project is `aa00083-r`. From empty directories, `up --wait` returns in about 20 seconds.

The base file's proof server is the relay's own: it proves only the DUST spend the relay adds.
`docker-compose.user-prover.yml` adds `proof-server-user` (the same release, port `AA00083_USER_PROOF_PORT`), the
proof server a dApp user runs on their own machine; the tests prove every contract circuit with it.

Check that the network works: the node's best block number grows, and the indexer's block at the node's finalized
height has the node's finalized hash.

```sh
curl -s -H 'Content-Type: application/json' \
  -d '{"id":1,"jsonrpc":"2.0","method":"chain_getFinalizedHead","params":[]}' http://127.0.0.1:<node port>
curl -s -H 'Content-Type: application/json' \
  -d '{"query":"{ block { height hash protocolVersion } }"}' http://127.0.0.1:<indexer port>/api/v4/graphql
```

The dev chain's genesis-funded wallet has the seed
`0000000000000000000000000000000000000000000000000000000000000001`.

## Stop

```sh
docker --context default compose --env-file "$DATA/run.env" -f relay/test/localnet/docker-compose.yml \
  -f relay/test/localnet/docker-compose.user-prover.yml down
docker --context default ps -a --filter label=com.docker.compose.project=aa00083-r   # prints only the header
```

`down` removes the containers and the network. The chain stays in `$DATA`; delete that directory for a new chain.
Never reuse an indexer directory with a different node directory: the indexer would hold another chain's blocks.
