#!/usr/bin/env bash
# Starts everything the page needs, on 127.0.0.1 only:
#   - your proof server and the relay's proof server (Docker, restart policy "no"),
#   - the relay, the mock UmbraDB and the page's host (Node, in the background).
# Then it waits until each answers and the relay's wallet is synced, and prints what to enter in the page's Config.
# The page's host offers the stack's addresses and network to the Config card's "Use test values" button; the relay
# token is never among them.
#
#   scripts/stack-start.sh <config file>
#
# The config file is a copy of scripts/stack.conf.example. Everything this script starts is listed in
# <STACK_DIR>/started; scripts/stack-stop.sh removes exactly that. If a step fails, this script removes what it has
# started. It never reads the secrets file and never prints a secret: the relay and the page's host read the secrets
# file themselves, and the relay token is written to a file (mode 600), never shown.
set -euo pipefail

. "$(cd "$(dirname "$0")" && pwd)/stack-lib.sh"
read_config "${1:-}"

# ── Checks before anything starts ──────────────────────────────────────────

command -v docker >/dev/null || die "docker is not installed"
command -v node >/dev/null || die "node is not installed"
command -v curl >/dev/null || die "curl is not installed"
node_major=$(node -p 'process.versions.node.split(".")[0]')
[ "$node_major" -ge 24 ] || die "Node 24 or later is needed; this is Node $(node -v)"
docker info >/dev/null 2>&1 || die "Docker does not answer (is it running? set DOCKER_CONTEXT in the config if you use several contexts)"

[ -f "$SECRETS_FILE" ] || die "SECRETS_FILE: no file at $SECRETS_FILE"
node -e 'process.exit(require("fs").statSync(process.argv[1]).mode & 0o077 ? 1 : 0)' "$SECRETS_FILE" ||
  die "SECRETS_FILE can be read by other users; run: chmod 600 $SECRETS_FILE"
[ -f "$PAGE_DIST/index.html" ] || die "PAGE_DIST: no built page at $PAGE_DIST (build it: see docs/runbook.md)"
[ -d "$PASSPORT_DIR/contract/contracts/managed/account" ] || die "PASSPORT_DIR: no compiled account contract under $PASSPORT_DIR"
[ -d "$CFT_DIR/contract/managed" ] || die "CFT_DIR: no compiled UmbraCft under $CFT_DIR"
for pkg in relay mock-umbradb page; do
  [ -d "$REPO/$pkg/node_modules" ] || die "$pkg has no node_modules: run npm ci in $REPO/$pkg"
done

mkdir -p "$STACK_DIR"
chmod 700 "$STACK_DIR"
if [ -s "$STARTED" ]; then
  die "$STARTED lists a stack that is still recorded as running; run scripts/stack-stop.sh $CONF first"
fi
for key in PAGE_PORT RELAY_PORT MOCK_PORT USER_PROOF_PORT RELAY_PROOF_PORT; do
  eval "p=\${$key}"
  port_free "$p" || die "$key: port $p on 127.0.0.1 is in use; choose another in $CONF"
done
for c in user-proof relay-proof; do
  [ -z "$(container_id "$NAME-$c")" ] || die "a container named $NAME-$c exists already; remove it or change NAME in $CONF"
done
if [ ! -f "$RELAY_STATE_DIR/wallet-state.json" ]; then
  say "note: no saved wallet state in $RELAY_STATE_DIR: the relay syncs from the network's start, which can take hours"
fi

: > "$STARTED"
chmod 600 "$STARTED"

failed() {
  trap - EXIT INT TERM
  say "the start failed; removing what this script started" >&2
  "$STACK_LIB_DIR/stack-stop.sh" "$CONF" >&2 || true
  exit 1
}
trap failed EXIT INT TERM

# ── The relay token ────────────────────────────────────────────────────────

umask 077
if [ ! -s "$TOKEN_FILE" ]; then
  node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))' > "$TOKEN_FILE"
fi
node -e 'const fs = require("fs"); process.stdout.write("Authorization: Bearer " + fs.readFileSync(process.argv[1], "utf8").trim() + "\n")' \
  "$TOKEN_FILE" > "$AUTH_FILE"
chmod 600 "$TOKEN_FILE" "$AUTH_FILE"

# ── The two proof servers ──────────────────────────────────────────────────

start_proof_server() { # <role> <port>
  local cname="$NAME-$1" id
  say "starting $cname (127.0.0.1:$2)"
  id=$(docker run -d --name "$cname" --restart no --cpus "$PROOF_CPUS" --memory "$PROOF_MEMORY" \
    -p "127.0.0.1:$2:6300" "$PROOF_IMAGE")
  printf 'container %s %s\n' "$cname" "$id" >> "$STARTED"
}

wait_proof_server() { # <role> <port>
  local i v
  for i in $(seq 1 120); do
    v=$(curl -s --max-time 2 "http://127.0.0.1:$2/version" || true)
    if [ "$v" = "9.0.2" ]; then
      say "$NAME-$1 answers: version $v"
      return 0
    fi
    sleep 1
  done
  die "$NAME-$1 did not answer on 127.0.0.1:$2 within 120 s (docker logs $NAME-$1)"
}

start_proof_server user-proof "$USER_PROOF_PORT"
start_proof_server relay-proof "$RELAY_PROOF_PORT"
wait_proof_server user-proof "$USER_PROOF_PORT"
wait_proof_server relay-proof "$RELAY_PROOF_PORT"

# ── The Node services ──────────────────────────────────────────────────────

# Starts `node <flags> <script>` in the background with only the given environment (and PATH, HOME, TMPDIR), output
# appended to <STACK_DIR>/<name>.log, and records its process id; LAST_PID is that id.
start_node() { # <name> <dir> <script> <node flags> -- <VAR=value>...
  local name=$1 dir=$2 script=$3 flags=$4 log="$STACK_DIR/$1.log" pid
  shift 5
  say "starting the $name ($script)"
  printf '\n== %s start\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$log"
  (cd "$dir" && exec nohup env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" "$@" \
    node $flags "$script" >> "$log" 2>&1 < /dev/null) &
  pid=$!
  printf 'process %s %s %s\n' "$pid" "$name" "$script" >> "$STARTED"
  LAST_PID=$pid
}

alive() { # <name> <pid>
  [ -n "$(command_of "$2")" ] && return 0
  say "the $1 stopped; the last lines of $STACK_DIR/$1.log:" >&2
  tail -n 5 "$STACK_DIR/$1.log" >&2 || true
  return 1
}

ORIGINS="http://127.0.0.1:$PAGE_PORT,http://localhost:$PAGE_PORT"

start_node relay "$REPO/relay" "$REPO/relay/src/main.ts" '--dns-result-order=ipv4first --disable-warning=ExperimentalWarning' -- \
  RELAY_SECRETS_ENV_FILE="$SECRETS_FILE" RELAY_MNEMONIC_VAR="$RELAY_MNEMONIC_VAR" \
  RELAY_INDEXER_HTTP="$INDEXER_HTTP" RELAY_INDEXER_WS="$INDEXER_WS" RELAY_NODE="$NODE_WS" \
  RELAY_PROOF_SERVER="http://127.0.0.1:$RELAY_PROOF_PORT" RELAY_NETWORK_ID="$NETWORK_ID" \
  RELAY_STATE_DIR="$RELAY_STATE_DIR" RELAY_HOST=127.0.0.1 RELAY_PORT="$RELAY_PORT" \
  RELAY_TOKEN_FILE="$TOKEN_FILE" RELAY_CORS_ORIGINS="$ORIGINS"
RELAY_PID=$LAST_PID

start_node mock-umbradb "$REPO/mock-umbradb" "$REPO/mock-umbradb/src/main.ts" '--disable-warning=ExperimentalWarning' -- \
  MOCK_UMBRADB_HOST=127.0.0.1 MOCK_UMBRADB_PORT="$MOCK_PORT"
MOCK_PID=$LAST_PID

start_node page-host "$REPO/page" "$REPO/page/host/src/main.ts" '--disable-warning=ExperimentalWarning' -- \
  PASSPORT_DIR="$PASSPORT_DIR" CFT_DIR="$CFT_DIR" PAGE_HOST_DIST="$PAGE_DIST" PAGE_HOST_ADDRESS=127.0.0.1 \
  PAGE_HOST_PORT="$PAGE_PORT" PAGE_HOST_INDEXER_HTTP="$INDEXER_HTTP" PAGE_HOST_INDEXER_WS="$INDEXER_WS" \
  PAGE_HOST_SECRETS_ENV_FILE="$SECRETS_FILE" \
  PAGE_HOST_TEST_PROOF_SERVER="http://127.0.0.1:$USER_PROOF_PORT" PAGE_HOST_TEST_RELAY="http://127.0.0.1:$RELAY_PORT" \
  PAGE_HOST_TEST_UMBRA="http://127.0.0.1:$MOCK_PORT" PAGE_HOST_TEST_NETWORK="$NETWORK_ID" \
  PAGE_HOST_UMBRADB_URL="${UMBRADB_URL:-}" \
  PAGE_HOST_TEE_ATTESTATION_URL="${UMBRADB_TEE_ATTESTATION_URL:-}" PAGE_HOST_TEE_WARDEN_URL="${UMBRADB_TEE_WARDEN_URL:-}" \
  PAGE_HOST_TEE_APPLICATION_ID="${UMBRADB_TEE_APPLICATION_ID:-}" PAGE_HOST_TEE_REGISTRATION_ID="${UMBRADB_TEE_REGISTRATION_ID:-}"
HOST_PID=$LAST_PID

wait_http() { # <name> <pid> <url>
  local i code
  for _ in $(seq 1 60); do
    alive "$1" "$2" || exit 1
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$3" || true)
    if [ "$code" != "000" ]; then
      say "the $1 answers on $3"
      return 0
    fi
    sleep 1
  done
  die "the $1 did not answer on $3 within 60 s (see $STACK_DIR/$1.log)"
}

wait_http mock-umbradb "$MOCK_PID" "http://127.0.0.1:$MOCK_PORT/"
wait_http page-host "$HOST_PID" "http://127.0.0.1:$PAGE_PORT/host/status"
wait_http relay "$RELAY_PID" "http://127.0.0.1:$RELAY_PORT/status"

# ── The relay's wallet ─────────────────────────────────────────────────────

relay_field() { # <JavaScript expression over the /status answer j>
  curl -s --max-time 5 -H @"$AUTH_FILE" "http://127.0.0.1:$RELAY_PORT/status" |
    node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { const j = JSON.parse(s); process.stdout.write(String(eval(process.argv[1]))); } catch { process.stdout.write("?"); }
    })' "$1"
}

say "waiting for the relay's wallet to sync (at most $SYNC_WAIT s; progress in $STACK_DIR/relay.log)"
waited=0
synced=$(relay_field 'j.synced === true')
while [ "$synced" != "true" ] && [ "$waited" -lt "$SYNC_WAIT" ]; do
  alive relay "$RELAY_PID" || exit 1
  sleep 5
  waited=$((waited + 5))
  synced=$(relay_field 'j.synced === true')
done

trap - EXIT INT TERM

say ""
if [ "$synced" = "true" ]; then
  say "The relay's wallet is synced: $(relay_field 'j.balances.dust') DUST, shielded address $(relay_field 'j.addresses.shielded')"
else
  say "The relay's wallet is still syncing; it keeps running. The page's operations wait until it is synced."
  say "Watch $STACK_DIR/relay.log for \"wallet synced\"."
fi
say ""
say "Open the page:  http://127.0.0.1:$PAGE_PORT"
say ""
say "In the page, open the Config card (click Config), press \"Use test values\", paste the relay token, and Save:"
say "  Your proof server   http://127.0.0.1:$USER_PROOF_PORT"
say "  Relay               http://127.0.0.1:$RELAY_PORT"
say "  UmbraDB JSON-RPC    http://127.0.0.1:$MOCK_PORT"
say "  Midnight network    $NETWORK_ID"
say "  Relay token         the text in $TOKEN_FILE (Use test values leaves it to you)"
[ -z "${UMBRADB_URL:-}" ] || say "Check UmbraDB compares the balances with $UMBRADB_URL (through the page's host)."
[ -z "${UMBRADB_TEE_ATTESTATION_URL:-}" ] || say "UmbraDB is the attested one at $UMBRADB_TEE_ATTESTATION_URL: the page verifies its TEE before sending it a key."
say ""
say "From another computer, forward the four ports the browser uses (layout b):"
say "  ssh -N -L 127.0.0.1:$PAGE_PORT:127.0.0.1:$PAGE_PORT -L 127.0.0.1:$RELAY_PORT:127.0.0.1:$RELAY_PORT -L 127.0.0.1:$MOCK_PORT:127.0.0.1:$MOCK_PORT -L 127.0.0.1:$USER_PROOF_PORT:127.0.0.1:$USER_PROOF_PORT <user>@<this computer>"
say ""
say "Stop everything:  scripts/stack-stop.sh $CONF"
