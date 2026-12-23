#!/usr/bin/env bash
# shellcheck disable=SC2029 # ssh commands expand on the laptop on purpose: they hold only fixed values.
# Deploys the page to the UmbraDB host and restarts its host there. Run it from the laptop, in this repository.
#
#   PASSPORT_DIR=<build> CFT_DIR=<build> scripts/page-deploy.sh [--skip-checks]
#                                         typecheck and run the page's Node tests, build, ship and restart
#   scripts/page-deploy.sh status         what is deployed, the service's state and the host's /host/status summary
#   scripts/page-deploy.sh logs           follow the page host's log
#   scripts/page-deploy.sh rollback       go back to the version before the last deploy (once: it swaps the two)
#
# The host (DEPLOY_HOST, default umbradb: the one `ssh umbradb` reaches) runs the page's host as the systemd unit
# umbra-evm-page, user umbra-evm-page, on 127.0.0.1 behind nginx (https://preprod.evm-demo.umbradb.com), beside the
# relay.
# docs/deployment.md sets that up once. This script only replaces what the unit serves; it never touches the settings
# (/etc/umbra-evm-page/page.env), the secrets (/etc/umbra-evm-page/secrets.env), the unit or nginx: change those on the
# host, then `sudo systemctl restart umbra-evm-page`.
#
# What it ships, built and gathered on the laptop (the page's host has no runtime dependency, so nothing is installed
# on the host): the built page (dist/), the host's code (host/src/), and the circuit files of the Passport build
# (PASSPORT_DIR) and of the UmbraCft build (CFT_DIR) that the page is built against. The page pins each build's
# integrity manifest, so the three always ship together. A deploy builds the new tree next to the running one
# (app.next, unchanged files hard-linked from app), stops the host, swaps the trees (the old one becomes app.prev) and
# starts it. The page keeps nothing on the host, so a restart loses only requests in flight.
set -euo pipefail

HOST=${DEPLOY_HOST:-umbradb}
STAGE=/mnt/data/umbra-evm-page-stage  # the login's copy, kept between deploys so rsync sends only changes
BASE=/mnt/data/umbra-evm-page         # app, app.prev, app.next
UNIT=umbra-evm-page
SERVICE_USER=umbra-evm-page
ENV_FILE=/etc/umbra-evm-page/page.env

log() { printf '\033[1m==> %s\033[0m\n' "$*" >&2; }
die() { printf 'page-deploy.sh: %s\n' "$*" >&2; exit 1; }

# ---- on the host (run as root through sudo, from the staged copy of this script) ---------------------------------

# A path of the page's host, from its loopback port in the settings.
host_get() {
  local port; port=$(sed -n 's/^[[:space:]]*PAGE_HOST_PORT=//p' "$ENV_FILE" | tail -n1)
  curl -fsS --max-time 10 "http://127.0.0.1:${port:-8080}$1"
}

# One line from /host/status and /host/config: the network, the relay, the proof server and the attested UmbraDB.
host_status_line() {
  { host_get /host/config && echo && host_get /host/status; } 2> /dev/null | python3 -c '
import json, sys
c, s = [json.loads(l) for l in sys.stdin.read().splitlines()[:2]]
tee = s.get("umbradbTee") or {}
print("network=%s relay=%s proofServer=%s umbradb=%s" % (
    c.get("networkId"), c.get("relayUrl"), c.get("proofServer"),
    ("attested %s registration %s..." % (tee["attestationUrl"], tee["registrationId"][:16])) if tee else (s.get("umbradbUpstream") or "none")))' \
    || echo "not answering"
}

# Waits until the page's host answers (it starts in a second or two).
host_wait_up() {
  local i
  for ((i = 0; i < 30; i++)); do
    if host_get /host/status > /dev/null 2>&1; then
      echo "page host up: $(host_status_line)"; return 0
    fi
    systemctl is-active --quiet "$UNIT" || { journalctl -u "$UNIT" -n 30 --no-pager -o cat; die "$UNIT stopped"; }
    sleep 1
  done
  journalctl -u "$UNIT" -n 30 --no-pager -o cat
  die "the page host is running but does not answer after 30 s: follow it with scripts/page-deploy.sh logs"
}

host_deploy() {
  [[ -f $STAGE/.commit && -f $STAGE/app/dist/index.html ]] || die "nothing staged in $STAGE"
  local commit; commit=$(< "$STAGE/.commit")
  mkdir -p "$BASE/app"
  rm -rf "$BASE/app.next"
  rsync -a --delete --link-dest="$BASE/app/" "$STAGE/app/" "$BASE/app.next/"
  printf 'commit %s\ndeployed %s by %s\n' "$commit" "$(date -u +%FT%TZ)" "${SUDO_USER:-root}" > "$BASE/app.next/DEPLOYED"
  chown -R "$SERVICE_USER:$SERVICE_USER" "$BASE/app.next"

  systemctl stop "$UNIT"
  rm -rf "$BASE/app.prev"
  mv "$BASE/app" "$BASE/app.prev"
  mv "$BASE/app.next" "$BASE/app"
  systemctl start "$UNIT"
  echo "deployed $commit (the previous version is in app.prev: scripts/page-deploy.sh rollback)"
  host_wait_up
}

host_rollback() {
  [[ -d $BASE/app.prev ]] || die "no previous version in $BASE/app.prev"
  echo "from: $(head -n1 "$BASE/app/DEPLOYED" 2> /dev/null || echo unknown)"
  echo "to:   $(head -n1 "$BASE/app.prev/DEPLOYED" 2> /dev/null || echo unknown)"
  systemctl stop "$UNIT"
  mv "$BASE/app" "$BASE/app.swap"
  mv "$BASE/app.prev" "$BASE/app"
  mv "$BASE/app.swap" "$BASE/app.prev"
  systemctl start "$UNIT"
  host_wait_up
}

host_show_status() {
  local deployed; deployed=$({ tr '\n' ' ' < "$BASE/app/DEPLOYED"; } 2> /dev/null) || true
  echo "deployed: ${deployed:-unknown}"
  local previous=none
  [[ ! -d $BASE/app.prev ]] || previous=$(head -n1 "$BASE/app.prev/DEPLOYED" 2> /dev/null || echo unknown)
  echo "previous: $previous"
  echo "service:  $(systemctl is-active "$UNIT"), since $(systemctl show "$UNIT" -p ActiveEnterTimestamp --value)"
  echo "page:     $(host_status_line)"
}

if [[ ${1:-} == --on-host ]]; then
  [[ $EUID == 0 ]] || die "--on-host runs as root"
  exec 9> /run/umbra-evm-page-deploy.lock
  flock -n 9 || die "another deploy is running on this host"
  case ${2:-} in
    deploy) host_deploy ;;
    rollback) host_rollback ;;
    status) host_show_status ;;
    *) die "unknown host command: ${2:-}" ;;
  esac
  exit 0
fi

# ---- on the laptop ------------------------------------------------------------------------------------------------

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
PAGE=$REPO/page

# Runs this script's host part as root, from the staged copy (the one just synced, or the last one).
on_host() { ssh "$HOST" "sudo bash $STAGE/page-deploy.sh --on-host $1"; }

# The Passport and UmbraCft builds: given, compiled, and the ones the page's build links to.
builds() {
  [[ -n ${PASSPORT_DIR:-} && -n ${CFT_DIR:-} ]] || die "set PASSPORT_DIR and CFT_DIR to the builds the page is built against"
  PASSPORT_DIR=$(cd "$PASSPORT_DIR" && pwd)
  CFT_DIR=$(cd "$CFT_DIR" && pwd)
  PASSPORT_CIRCUITS=$PASSPORT_DIR/contract/contracts/managed/account
  CFT_CIRCUITS=$CFT_DIR/contract/managed
  [[ -d $PASSPORT_CIRCUITS/keys ]] || die "PASSPORT_DIR: no compiled account contract with keys under $PASSPORT_DIR"
  [[ -d $CFT_CIRCUITS/keys ]] || die "CFT_DIR: no compiled UmbraCft with keys under $CFT_DIR"
  [[ $(cd "$PAGE/.passport-managed" 2> /dev/null && pwd -P) == "$(cd "$PASSPORT_DIR/contract/contracts/managed" && pwd -P)" ]] \
    || die "the page is linked to another Passport build: run (cd page && npm run passport:link -- $PASSPORT_DIR)"
  [[ $(cd "$PAGE/.cft-managed" 2> /dev/null && pwd -P) == "$(cd "$CFT_CIRCUITS" && pwd -P)" ]] \
    || die "the page is linked to another UmbraCft build: run (cd page && npm run cft:link -- $CFT_DIR)"
}

checks() {
  log "typecheck"
  (cd "$PAGE" && npm run -s typecheck)
  log "the page's Node tests"
  (cd "$PAGE" && npm test > /dev/null 2>&1) || die "the page's Node tests fail: run (cd page && npm test)"
}

# Builds the page and gathers what the host serves into a local tree, the same layout as on the host.
gather() {
  local out=$1
  log "building the page"
  (cd "$PAGE" && PAGE_DIST="$out/app/dist" npm run -s build > "$out/build.log" 2>&1) || { tail -n 20 "$out/build.log"; die "the build failed"; }
  mkdir -p "$out/app/host" "$out/app/passport/contract/contracts/managed" "$out/app/cft/contract"
  cp -a "$PAGE/host/src" "$out/app/host/src"
  # The host's TypeScript runs directly as ES modules: this is all of package.json that Node reads.
  printf '{ "private": true, "type": "module" }\n' > "$out/app/package.json"
  cp -a "$PASSPORT_CIRCUITS" "$out/app/passport/contract/contracts/managed/account"
  cp -a "$CFT_CIRCUITS" "$out/app/cft/contract/managed"
  cp "$REPO/scripts/page-deploy.sh" "$out/page-deploy.sh"
}

# Sends the gathered tree to the stage (only what changed), and records the commit, marked -dirty when the tree has
# changes.
sync() {
  local out=$1 commit; commit=$(git -C "$REPO" rev-parse --short HEAD)
  [[ -z $(git -C "$REPO" status --porcelain) ]] || commit+="-dirty"
  echo "$commit" > "$out/.commit"
  log "syncing $commit to $HOST:$STAGE"
  rsync -az --delete --exclude=/build.log "$out/" "$HOST:$STAGE/"
}

case ${1:-} in
  "" | --skip-checks)
    builds
    [[ ${1:-} == --skip-checks ]] || checks
    out=$(mktemp -d "${TMPDIR:-/tmp}/page-deploy.XXXXXX")
    trap 'rm -rf "$out"' EXIT
    gather "$out"
    sync "$out"
    log "restarting on $HOST"
    on_host deploy
    ;;
  status) on_host status ;;
  logs) ssh -t "$HOST" "sudo journalctl -u $UNIT -n 100 -f -o cat" ;;
  rollback)
    log "rolling back on $HOST"
    on_host rollback
    ;;
  *) sed -n '3,9p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2 ;;
esac
