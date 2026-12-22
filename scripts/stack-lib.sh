# Shared by stack-start.sh, stack-stop.sh and stack-deposit.sh: reads the stack's config file and checks it. Runs on
# bash 3.2 (macOS) and later. Nothing here reads the secrets file or prints a secret.

STACK_LIB_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$STACK_LIB_DIR/.." && pwd)

# The proof server image, by digest (amd64 and arm64).
PROOF_IMAGE='midnightntwrk/proof-server:9.0.2@sha256:787ef99db4b4706eb14d94ad389ca45f1c09bcdf740afecb01899bfbda63dc64'

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

say() {
  printf '%s\n' "$*"
}

# The settings a config file may hold. Each is read as written: nothing in the file is run or expanded.
STACK_SETTINGS='STACK_DIR SECRETS_FILE DEPOSIT_MNEMONIC_VAR DEPOSIT_START_STATE PASSPORT_DIR CFT_DIR PAGE_DIST RELAY_URL
NETWORK_ID NODE_WS INDEXER_HTTP INDEXER_WS PAGE_PORT USER_PROOF_PORT NAME PROOF_CPUS PROOF_MEMORY SYNC_WAIT DOCKER_CONTEXT
UMBRADB_URL UMBRADB_TEE_ATTESTATION_URL UMBRADB_TEE_WARDEN_URL UMBRADB_TEE_APPLICATION_ID UMBRADB_TEE_REGISTRATION_ID'

# Settings an older config may still hold, accepted and ignored so that it still loads: the stack no longer starts a
# mock UmbraDB (MOCK_PORT) or a relay of its own (the rest; RELAY_URL names a running one).
RETIRED_SETTINGS='MOCK_PORT RELAY_PORT RELAY_PROOF_PORT RELAY_STATE_DIR RELAY_MNEMONIC_VAR'

# Reads `KEY=value` lines of the config file $1 into the shell variables of the same names, then checks them.
read_config() {
  CONF=$1
  [ -n "$CONF" ] || die "give the config file (a copy of scripts/stack.conf.example) as the first argument"
  [ -f "$CONF" ] || die "no config file at $CONF"
  local line key value n=0 known inherited_context=${DOCKER_CONTEXT:-} retired=''
  for key in $STACK_SETTINGS; do
    printf -v "$key" '%s' ''
  done
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    line=${line%$'\r'}
    line=${line#"${line%%[![:space:]]*}"}
    case $line in '' | '#'*) continue ;; esac
    case $line in *=*) ;; *) die "$CONF line $n: not KEY=value" ;; esac
    key=${line%%=*}
    value=${line#*=}
    value=${value%"${value##*[![:space:]]}"}
    known=no
    for k in $STACK_SETTINGS; do
      [ "$k" = "$key" ] && known=yes
    done
    if [ "$known" = no ]; then
      for k in $RETIRED_SETTINGS; do
        [ "$k" = "$key" ] && known=retired
      done
      [ "$known" = retired ] || die "$CONF line $n: unknown setting $key"
      retired="$retired $key"
      continue
    fi
    printf -v "$key" '%s' "$value"
  done < "$CONF"

  : "${NETWORK_ID:=preprod}"
  : "${DEPOSIT_MNEMONIC_VAR:=DEPOSIT_MNEMONIC}"
  : "${INDEXER_HTTP:=https://midnight-preprod.blockfrost.io/api/v0}"
  if [ -z "$INDEXER_WS" ]; then
    case $INDEXER_HTTP in
      https://*) INDEXER_WS="wss://${INDEXER_HTTP#https://}/ws" ;;
      http://*) INDEXER_WS="ws://${INDEXER_HTTP#http://}/ws" ;;
      *) die "INDEXER_HTTP must start with http:// or https://" ;;
    esac
  fi
  : "${NAME:=umbra-evm}"
  : "${PROOF_CPUS:=6}"
  : "${PROOF_MEMORY:=20g}"
  : "${SYNC_WAIT:=900}"
  [ -z "$retired" ] || say "note: no longer used, and ignored:$retired; you can remove them from $CONF" >&2

  local missing='' p
  for key in STACK_DIR SECRETS_FILE PASSPORT_DIR CFT_DIR PAGE_DIST PAGE_PORT USER_PROOF_PORT; do
    eval "value=\${$key}"
    [ -n "$value" ] || missing="$missing $key"
  done
  [ -z "$missing" ] || die "$CONF does not set:$missing"
  for key in STACK_DIR SECRETS_FILE PASSPORT_DIR CFT_DIR PAGE_DIST DEPOSIT_START_STATE; do
    eval "value=\${$key}"
    [ -n "$value" ] || continue
    case $value in /*) ;; *) die "$key must be an absolute path (no ~): $value" ;; esac
  done
  RELAY_URL=${RELAY_URL%/}
  case $RELAY_URL in '' | https://?* | http://?*) ;; *) die "RELAY_URL must start with https:// or http://: $RELAY_URL" ;; esac
  local seen=' '
  for key in PAGE_PORT USER_PROOF_PORT; do
    eval "p=\${$key}"
    case $p in '' | *[!0-9]*) die "$key must be a port number: $p" ;; esac
    [ "$p" -ge 10000 ] && [ "$p" -le 65535 ] || die "$key must be from 10000 to 65535: $p"
    case $seen in *" $p "*) die "$key: port $p is used twice" ;; esac
    seen="$seen$p "
  done
  case $NAME in '' | *[!a-z0-9_.-]* | [!a-z0-9]*) die "NAME: lower-case letters, digits, '.', '_' and '-': $NAME" ;; esac
  case $SYNC_WAIT in '' | *[!0-9]*) die "SYNC_WAIT must be a number of seconds: $SYNC_WAIT" ;; esac
  case $NODE_WS in '' | ws://* | wss://*) ;; *) die "NODE_WS must start with ws:// or wss://: $NODE_WS" ;; esac
  # An empty DOCKER_CONTEXT keeps the one this shell has, if any.
  [ -n "$DOCKER_CONTEXT" ] || DOCKER_CONTEXT=$inherited_context
  if [ -n "$DOCKER_CONTEXT" ]; then export DOCKER_CONTEXT; else unset DOCKER_CONTEXT; fi

  STARTED="$STACK_DIR/started"
}

# Exits 0 when nothing on this computer listens on 127.0.0.1:$1.
port_free() {
  node -e '
    const s = require("net").createServer();
    s.once("error", () => process.exit(1));
    s.listen(Number(process.argv[1]), "127.0.0.1", () => s.close(() => process.exit(0)));
  ' "$1"
}

# The command line of process $1, or nothing when it is gone.
command_of() {
  ps -ww -p "$1" -o command= 2>/dev/null || true
}

# The id of the container named $1, or nothing.
container_id() {
  docker inspect -f '{{.Id}}' "$1" 2>/dev/null || true
}
