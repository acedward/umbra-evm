#!/usr/bin/env bash
# Stops what scripts/stack-start.sh started, and nothing else: each process and container listed in
# <STACK_DIR>/started, by its recorded process id or container name. A process is stopped only while its command line
# still names the recorded script, and a container is removed only while its name still has the recorded id.
#
#   scripts/stack-stop.sh <config file>
#
# The relay saves its wallet state when it stops. Logs and the deposit wallet's state stay in STACK_DIR.
set -euo pipefail

. "$(cd "$(dirname "$0")" && pwd)/stack-lib.sh"
read_config "${1:-}"

if [ ! -s "$STARTED" ]; then
  say "nothing recorded in $STARTED: nothing to stop"
  exit 0
fi

# Processes first, in the reverse of their start (the page's host, then the relay), so that the relay's proof server
# outlives the relay.
lines=$(cat "$STARTED")
procs=$(printf '%s\n' "$lines" | awk '$1 == "process" { l[n++] = $0 } END { for (i = n - 1; i >= 0; i--) print l[i] }')
conts=$(printf '%s\n' "$lines" | awk '$1 == "container"')
left=''

while read -r kind pid name script; do
  [ -n "${kind:-}" ] || continue
  cmd=$(command_of "$pid")
  case $cmd in
    '') say "the $name (process $pid) has already stopped" ;;
    *"$script"*)
      say "stopping the $name (process $pid)"
      kill -TERM "$pid" 2>/dev/null || true
      i=0
      while [ -n "$(command_of "$pid")" ] && [ "$i" -lt 60 ]; do
        sleep 1
        i=$((i + 1))
      done
      if [ -n "$(command_of "$pid")" ]; then
        say "the $name did not stop within 60 s; killing it"
        kill -KILL "$pid" 2>/dev/null || true
      fi
      ;;
    *)
      say "process $pid is no longer the $name; left alone"
      ;;
  esac
done <<EOF
$procs
EOF

while read -r kind cname id; do
  [ -n "${kind:-}" ] || continue
  now=$(container_id "$cname")
  if [ -z "$now" ]; then
    say "container $cname is gone already"
  elif [ "$now" = "$id" ]; then
    say "removing container $cname"
    docker rm -f "$cname" >/dev/null || left="$left $cname"
  else
    say "container $cname is not the one this stack started; left alone"
  fi
done <<EOF
$conts
EOF

[ -z "$left" ] || die "could not remove:$left; $STARTED is kept"
: > "$STARTED"
say "stopped; logs are in $STACK_DIR"
