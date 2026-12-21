# Your proof server

The page proves every Passport transaction it builds (the account's activation, a withdrawal, keeping the change) in a
proof server that you run on your own computer: the stock Midnight image `midnightntwrk/proof-server:9.0.2`. The relay
proves only the DUST spend that pays the fee.

## Start it

```sh
docker run --rm -p 127.0.0.1:6300:6300 midnightntwrk/proof-server:9.0.2
```

`-p 127.0.0.1:…` publishes the port on this computer only. The page's Settings card holds the proof server's URL. The
site gives it (`scripts/stack-start.sh` sets it to the stack's own proof server); without one it is
`http://localhost:6300`. To use your own proof server, or another port, change the first number of `-p` and the URL in
Settings together, and Save, for example `-p 127.0.0.1:16300:6300` and `http://localhost:16300`. The page keeps a
changed URL in this browser; Use this site's settings goes back to the site's. Settings shows the `docker run` line
for the URL it holds.

## Check it

```sh
curl http://localhost:6300/version
```

The answer is `9.0.2`.

Before the page asks MetaMask for anything, it asks the proof server for its version. If the proof server does not
answer, the page stops, shows the `docker run` line with a Copy button, and signs and submits nothing.

## What it receives

For each proof, the page gets the circuit's files: it sends the circuit's ZKIR to the proof server's `/check`, then
the prover key with the transaction to its `/prove`. The keys are large:

| Circuit | Prover key | When |
|---|---|---|
| `activate_initial_device_with_evm_k256` | 136 MiB | creating the account (its last transaction) |
| `withdraw_shielded_with_evm_k256` | 544 MiB | Send |
| `append_inbox_with_evm_k256` | 272 MiB | keeping the change after a Send |

Each proof sends its key from the browser to the proof server. The page downloads a key from its host only once per
browser and contract build:

- In memory, the page keeps the files of the circuit it used last, so a proof's check and prove share one download.
- In the browser's storage (Cache Storage), the page stores each file while it downloads and reads it from there after
  a reload. The Activity log then reads "from browser storage · N MiB" and the host sends nothing. The page checks
  every file against the build's manifest, whichever way it came.
- The stored files of one build are named from its manifest's SHA-256. When the page starts, it deletes the stored
  files of other builds.
- Before it stores a file, the page asks the browser how much room is free, and drops the least recently used files
  until the new one fits. A file that still does not fit is kept in memory only, and the Activity log says so. The
  first stored file asks the browser to keep the storage (persistent), and the log shows its answer.
- A page without Cache Storage (served over plain http from another computer) keeps the files in memory only.

Settings shows the stored keys: "Stored proving keys: N files, X MiB of Y MiB available; persistent: yes/no", where Y is
what is stored plus what the browser has free. "Clear stored keys" deletes them. The first Send in a new browser
therefore moves about 0.8 GB from the host to the browser.

While a request runs, its Activity line reads "ongoing" with its elapsed time, and a thin line at the top of the page
moves. While a key downloads, the line also shows "N / T MiB" and its MiB/s, the line at the top fills to the
download's share, and the proof's step says "downloading the proving key".

The proof server answers requests from any web page (it returns the page's own origin in
`Access-Control-Allow-Origin`) and has no access control of its own. Publish its port on 127.0.0.1 only, so that no
other computer can use it.
