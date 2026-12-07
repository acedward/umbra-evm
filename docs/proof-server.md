# Your proof server

The page proves every Passport transaction it builds (the account's activation, a withdrawal, keeping the change) in a
proof server that you run on your own computer: the stock Midnight image `midnightntwrk/proof-server:9.0.2`. The relay
proves only the DUST spend that pays the fee.

## Start it

```sh
docker run --rm -p 127.0.0.1:6300:6300 midnightntwrk/proof-server:9.0.2
```

`-p 127.0.0.1:…` publishes the port on this computer only. The page's Config holds the proof server's URL; the default
is `http://localhost:6300`. To use another port, change the first number of `-p` and the URL in Config together, for
example `-p 127.0.0.1:16300:6300` and `http://localhost:16300`. Config shows the `docker run` line for the URL it
holds.

## Check it

```sh
curl http://localhost:6300/version
```

The answer is `9.0.2`.

Before the page asks MetaMask for anything, it asks the proof server for its version. If the proof server does not
answer, the page stops, shows the `docker run` line with a Copy button, and signs and submits nothing.

## What it receives

For each proof, the page downloads the circuit's files from its host: it sends the circuit's ZKIR to the proof
server's `/check`, then the prover key with the transaction to its `/prove`. The page keeps the files of the circuit it
used last until it is reloaded, so a proof downloads its key once, and the next proof of the same circuit downloads
nothing. While a key downloads, the
Activity log shows "downloading N / T MiB", and the proof's step says "downloading the proving key". The keys are
large:

| Circuit | Prover key | When |
|---|---|---|
| `activate_initial_device_with_evm_k256` | 136 MiB | creating the account (its last transaction) |
| `withdraw_shielded_with_evm_k256` | 544 MiB | Send |
| `append_inbox_with_evm_k256` | 272 MiB | keeping the change after a Send |

The first Send after a reload therefore moves about 0.8 GB from the host to the browser and from the browser to the
proof server.

The proof server answers requests from any web page (it returns the page's own origin in
`Access-Control-Allow-Origin`) and has no access control of its own. Publish its port on 127.0.0.1 only, so that no
other computer can use it.
