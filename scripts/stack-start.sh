#!/usr/bin/env bash
# Starts what the page needs on this computer, on 127.0.0.1 only:
#   - your proof server (Docker, restart policy "no"),
#   - the page's host (Node, in the background).
# The relay is not started here: RELAY_URL names a running midnight-relay. Before starting anything, this script checks
# that the relay answers without a token, is on NETWORK_ID and allows the page's origin; at the end it waits until the
# relay reports its wallet synced. The page's host gives the page the stack's proof server, RELAY_URL and network as
# the site's settings, so the page needs nothing entered.
#
#   scripts/stack-start.sh <config file>
#
# The config file is a copy of scripts/stack.conf.example. Everything this script starts is listed in
# <STACK_DIR>/started; scripts/stack-stop.sh removes exactly that. If a step fails, this script removes what it has
# started. It never reads the secrets file and never prints a secret: the page's host reads it itself.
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

[ -n "$RELAY_URL" ] || die "$CONF does not set RELAY_URL, the running relay that pays the fees"
[ -f "$SECRETS_FILE" ] || die "SECRETS_FILE: no file at $SECRETS_FILE"
node -e 'process.exit(require("fs").statSync(process.argv[1]).mode & 0o077 ? 1 : 0)' "$SECRETS_FILE" ||
  die "SECRETS_FILE can be read by other users; run: chmod 600 $SECRETS_FILE"
[ -f "$PAGE_DIST/index.html" ] || die "PAGE_DIST: no built page at $PAGE_DIST (build it: see docs/runbook.md)"
[ -d "$PASSPORT_DIR/contract/contracts/managed/account" ] || die "PASSPORT_DIR: no compiled account contract under $PASSPORT_DIR"
[ -d "$CFT_DIR/contract/managed" ] || die "CFT_DIR: no compiled UmbraCft under $CFT_DIR"
[ -d "$REPO/page/node_modules" ] || die "page has no node_modules: run npm ci in $REPO/page"
[ -n "${UMBRADB_URL:-}${UMBRADB_TEE_ATTESTATION_URL:-}" ] ||
  die "$CONF sets no UmbraDB: set UMBRADB_URL, or the four UMBRADB_TEE_* values; the page reads its accounts' coins from it"

mkdir -p "$STACK_DIR"
chmod 700 "$STACK_DIR"
if [ -s "$STARTED" ]; then
  die "$STARTED lists a stack that is still recorded as running; run scripts/stack-stop.sh $CONF first"
fi
for key in PAGE_PORT USER_PROOF_PORT; do
  eval "p=\${$key}"
  port_free "$p" || die "$key: port $p on 127.0.0.1 is in use; choose another in $CONF"
done
[ -z "$(container_id "$NAME-user-proof")" ] ||
  die "a container named $NAME-user-proof exists already; remove it or change NAME in $CONF"

# ── The relay ──────────────────────────────────────────────────────────────

# relay_status reads the relay's /status into RELAY_STATUS (it returns 1 when the relay does not answer); relay_field
# prints a JavaScript expression's value over that answer j, or ? when there is none.
RELAY_STATUS=''
relay_status() {
  local answer code
  RELAY_STATUS=''
  answer=$(curl -s -w '\n%{http_code}' --max-time 10 "$RELAY_URL/status" || true)
  code=${answer##*$'\n'}
  case $code in
    200) RELAY_STATUS=${answer%$'\n'*} ;;
    401) die "the relay at $RELAY_URL requires a bearer token, and the page sends none: use a relay without RELAY_TOKEN" ;;
    '' | 000) return 1 ;;
    *) die "the relay at $RELAY_URL answers GET /status with HTTP $code" ;;
  esac
}
relay_field() { # <JavaScript expression over the /status answer j>
  printf '%s' "$RELAY_STATUS" | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { const j = JSON.parse(s); process.stdout.write(String(eval(process.argv[1]))); } catch { process.stdout.write("?"); }
    })' "$1"
}
# Exits 0 when the relay answers a browser's preflight from origin $1 with that origin allowed.
relay_allows() {
  curl -s -o /dev/null -D - --max-time 10 -X OPTIONS -H "Origin: $1" -H 'Access-Control-Request-Method: POST' \
    -H 'Access-Control-Request-Headers: content-type' "$RELAY_URL/balance" 2>/dev/null |
    tr -d '\r' | grep -qix "access-control-allow-origin: $1"
}

relay_status || die "the relay does not answer at $RELAY_URL"
relay_network=$(relay_field 'j.networkId')
[ "$relay_network" = "$NETWORK_ID" ] || die "the relay at $RELAY_URL is on $relay_network, not NETWORK_ID $NETWORK_ID"
PAGE_ORIGIN="http://127.0.0.1:$PAGE_PORT"
relay_allows "$PAGE_ORIGIN" ||
  die "the relay at $RELAY_URL does not allow the page's origin $PAGE_ORIGIN: add it to the relay's RELAY_CORS_ORIGINS"
relay_allows "http://localhost:$PAGE_PORT" ||
  say "note: the relay does not allow http://localhost:$PAGE_PORT; open the page at $PAGE_ORIGIN"
say "the relay at $RELAY_URL answers, on $NETWORK_ID, and allows $PAGE_ORIGIN"

: > "$STARTED"
chmod 600 "$STARTED"

failed() {
  trap - EXIT INT TERM
  say "the start failed; removing what this script started" >&2
  "$STACK_LIB_DIR/stack-stop.sh" "$CONF" >&2 || true
  exit 1
}
trap failed EXIT INT TERM

umask 077

# ── Your proof server ──────────────────────────────────────────────────────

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
wait_proof_server user-proof "$USER_PROOF_PORT"

# ── The page's host ────────────────────────────────────────────────────────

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

start_node page-host "$REPO/page" "$REPO/page/host/src/main.ts" '--disable-warning=ExperimentalWarning' -- \
  PASSPORT_DIR="$PASSPORT_DIR" CFT_DIR="$CFT_DIR" PAGE_HOST_DIST="$PAGE_DIST" PAGE_HOST_ADDRESS=127.0.0.1 \
  PAGE_HOST_PORT="$PAGE_PORT" PAGE_HOST_INDEXER_HTTP="$INDEXER_HTTP" PAGE_HOST_INDEXER_WS="$INDEXER_WS" \
  PAGE_HOST_SECRETS_ENV_FILE="$SECRETS_FILE" \
  PAGE_HOST_PROOF_SERVER="http://127.0.0.1:$USER_PROOF_PORT" PAGE_HOST_RELAY="$RELAY_URL" \
  PAGE_HOST_NETWORK="$NETWORK_ID" \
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

wait_http page-host "$HOST_PID" "http://127.0.0.1:$PAGE_PORT/host/status"

# ── The relay's wallet ─────────────────────────────────────────────────────

synced=$(relay_field 'j.synced === true')
[ "$synced" = "true" ] || say "waiting for the relay to report its wallet synced (at most $SYNC_WAIT s)"
waited=0
while [ "$synced" != "true" ] && [ "$waited" -lt "$SYNC_WAIT" ]; do
  alive page-host "$HOST_PID" || exit 1
  sleep 5
  waited=$((waited + 5))
  relay_status || true
  synced=$(relay_field 'j.synced === true')
done

trap - EXIT INT TERM

say ""
if [ "$synced" = "true" ]; then
  say "The relay's wallet is synced: $(relay_field 'j.balances.dust') DUST, shielded address $(relay_field 'j.addresses.shielded')"
else
  say "The relay's wallet is still syncing. The page's operations wait until it is synced: watch $RELAY_URL/status."
fi
say ""
say "Open the page:  $PAGE_ORIGIN"
say ""
say "The page uses this stack's proof server, the relay at $RELAY_URL and $NETWORK_ID: there is nothing to enter."
[ -z "${UMBRADB_URL:-}" ] || say "UmbraDB: $UMBRADB_URL, through the page's host (not attested)."
[ -z "${UMBRADB_TEE_ATTESTATION_URL:-}" ] || say "UmbraDB: the attested one at $UMBRADB_TEE_ATTESTATION_URL; the page verifies its TEE before sending it a key."
say ""
say "From another computer, forward the two ports the browser uses (layout b); the browser reaches the relay itself:"
say "  ssh -N -L 127.0.0.1:$PAGE_PORT:127.0.0.1:$PAGE_PORT -L 127.0.0.1:$USER_PROOF_PORT:127.0.0.1:$USER_PROOF_PORT <user>@<this computer>"
say ""
say "Stop everything:  scripts/stack-stop.sh $CONF"
