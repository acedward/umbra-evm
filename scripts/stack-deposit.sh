#!/usr/bin/env bash
# Story 2's deposit: the relay's wallet deposits a shielded token into a Passport account, as a depositor's own
# wallet would (page/test/deposit/deposit-shielded.ts). It uses the relay's wallet (RELAY_MNEMONIC_VAR in the secrets
# file), the relay's Blockfrost project id and the relay's proof server, and pays its own fee. Run it while the stack
# runs and the page is not in an operation.
#
#   scripts/stack-deposit.sh <config file> balance
#   scripts/stack-deposit.sh <config file> deposit <account address> <account encryption key> <token type> <amount>
#
# `balance` prints the wallet's shielded address and balances. `deposit` deposits and waits until the wallet has
# applied its own spend. Each prints one line `RESULT {json}` (the transaction id is `txId`); progress goes to stderr.
# The first run bundles the script into <STACK_DIR>/deposit against the Passport build's packages. The wallet's synced
# state is kept in <STACK_DIR>/deposit-state.json (mode 600); the first run starts from the relay's saved state.
set -euo pipefail

. "$(cd "$(dirname "$0")" && pwd)/stack-lib.sh"
read_config "${1:-}"
shift
[ $# -ge 1 ] || die "usage: scripts/stack-deposit.sh <config file> balance | deposit <account address> <account encryption key> <token type> <amount>"

grep -q '^container .*-relay-proof ' "$STARTED" 2>/dev/null ||
  die "the stack is not running: start it with scripts/stack-start.sh $CONF"

BUNDLE="$STACK_DIR/deposit"
if [ ! -f "$BUNDLE/deposit-shielded.mjs" ]; then
  say "bundling the deposit script into $BUNDLE" >&2
  (cd "$REPO/page" && PASSPORT_DIR="$PASSPORT_DIR" node test/deposit/build.mjs "$BUNDLE") >&2
fi

umask 077
exec env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" \
  DEPOSIT_ENV_FILE="$SECRETS_FILE" DEPOSIT_MNEMONIC_VAR="$RELAY_MNEMONIC_VAR" \
  DEPOSIT_PROJECT_ID_VAR=RELAY_BLOCKFROST_PROJECT_ID DEPOSIT_NETWORK="$NETWORK_ID" \
  DEPOSIT_INDEXER_HTTP="$INDEXER_HTTP" DEPOSIT_INDEXER_WS="$INDEXER_WS" DEPOSIT_NODE_WS="$NODE_WS" \
  DEPOSIT_PROOF_SERVER="http://127.0.0.1:$RELAY_PROOF_PORT" DEPOSIT_STATE_FILE="$STACK_DIR/deposit-state.json" \
  DEPOSIT_START_STATE="$RELAY_STATE_DIR/wallet-state.json" \
  PASSPORT_ACCOUNT_ZK="$PASSPORT_DIR/contract/contracts/managed/account" \
  node --dns-result-order=ipv4first "$BUNDLE/deposit-shielded.mjs" "$@"
