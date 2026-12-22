#!/usr/bin/env bash
# Story 2's deposit: the deposit wallet deposits a shielded token into a Passport account, as a depositor's own
# wallet would (page/test/deposit/deposit-shielded.ts). It uses the deposit wallet (DEPOSIT_MNEMONIC_VAR in the secrets
# file), the page host's Blockfrost project id, NODE_WS and the stack's proof server, and pays its own fee from the
# wallet's DUST: the relay plays no part. Run it while the stack runs and the page is not in an operation.
#
#   scripts/stack-deposit.sh <config file> balance
#   scripts/stack-deposit.sh <config file> deposit <account address> <account encryption key> <token type> <amount>
#
# `balance` prints the wallet's shielded address and balances. `deposit` deposits and waits until the wallet has
# applied its own spend. Each prints one line `RESULT {json}` (the transaction id is `txId`); progress goes to stderr.
# The first run bundles the script into <STACK_DIR>/deposit against the Passport build's packages. The wallet's synced
# state is kept in <STACK_DIR>/deposit-state.json (mode 600); the first run starts from DEPOSIT_START_STATE when it is
# set, and otherwise syncs from the network's start, which takes hours.
set -euo pipefail

. "$(cd "$(dirname "$0")" && pwd)/stack-lib.sh"
read_config "${1:-}"
shift
[ $# -ge 1 ] || die "usage: scripts/stack-deposit.sh <config file> balance | deposit <account address> <account encryption key> <token type> <amount>"

grep -q '^container .*-user-proof ' "$STARTED" 2>/dev/null ||
  die "the stack is not running: start it with scripts/stack-start.sh $CONF"
[ -n "$NODE_WS" ] || die "$CONF does not set NODE_WS, which the deposit submits through"
[ -z "$DEPOSIT_START_STATE" ] || [ -f "$DEPOSIT_START_STATE" ] || die "DEPOSIT_START_STATE: no file at $DEPOSIT_START_STATE"

BUNDLE="$STACK_DIR/deposit"
if [ ! -f "$BUNDLE/deposit-shielded.mjs" ]; then
  say "bundling the deposit script into $BUNDLE" >&2
  (cd "$REPO/page" && PASSPORT_DIR="$PASSPORT_DIR" node test/deposit/build.mjs "$BUNDLE") >&2
fi

umask 077
exec env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" \
  DEPOSIT_ENV_FILE="$SECRETS_FILE" DEPOSIT_MNEMONIC_VAR="$DEPOSIT_MNEMONIC_VAR" \
  DEPOSIT_PROJECT_ID_VAR=PAGE_HOST_BLOCKFROST_PROJECT_ID DEPOSIT_NETWORK="$NETWORK_ID" \
  DEPOSIT_INDEXER_HTTP="$INDEXER_HTTP" DEPOSIT_INDEXER_WS="$INDEXER_WS" DEPOSIT_NODE_WS="$NODE_WS" \
  DEPOSIT_PROOF_SERVER="http://127.0.0.1:$USER_PROOF_PORT" DEPOSIT_STATE_FILE="$STACK_DIR/deposit-state.json" \
  DEPOSIT_START_STATE="$DEPOSIT_START_STATE" \
  PASSPORT_ACCOUNT_ZK="$PASSPORT_DIR/contract/contracts/managed/account" \
  node --dns-result-order=ipv4first "$BUNDLE/deposit-shielded.mjs" "$@"
