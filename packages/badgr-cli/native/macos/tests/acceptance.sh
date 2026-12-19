#!/bin/bash
set -euo pipefail

native_dir="$(cd "$(dirname "$0")/.." && pwd)"
cli="$native_dir/../../src/badgr.js"
scratch="$(mktemp -d)"
export BADGR_CONNECT_DIR="$scratch/connect"
unset BADGR_API_KEY
cpu_pids=""
pressure_pid=
cleanup() {
  for pid in $cpu_pids; do kill "$pid" 2>/dev/null || true; done
  if [ -n "$pressure_pid" ]; then sudo kill "$pressure_pid" 2>/dev/null || true; fi
  node "$cli" connect uninstall || true
  rm -rf "$scratch"
}
trap cleanup EXIT
connect() { node "$cli" connect "$@"; }
# `grep -q` in a pipeline exits at its first match, and under `pipefail` the producer's SIGPIPE then fails the whole pipeline even though the text matched (this made every
# check below report "not active" while the status said ACTIVE). Capture the output to a file first, then match the file.
status_has() {
  connect status > "$scratch/status.log" 2>&1 || true
  grep -q "$1" "$scratch/status.log"
}
await_active() {
  for attempt in $(seq 1 30); do
    if status_has 'BADGR CONNECT: ACTIVE'; then return; fi
    sleep 1
  done
  cat "$scratch/status.log"
  return 1
}

connect
await_active
connect resume

bash "$native_dir/bench.sh" 600 | tee "$scratch/bench.log"
awk '
  /processes_measured:/ { count = $2 }
  /peak_combined_rss_mb:/ { rss = $2 }
  /average_cpu_percent:/ { cpu = $2 }
  END { exit !(count >= 2 && rss > 0 && rss < 10 && cpu != "" && cpu < 0.5) }
' "$scratch/bench.log"

for core in $(seq 1 "$(sysctl -n hw.logicalcpu)"); do
  yes > /dev/null &
  cpu_pids="$cpu_pids $!"
done
sleep 35
await_active
for pid in $cpu_pids; do
  kill "$pid"
  wait "$pid" || true
done
cpu_pids=""
sudo -n /usr/bin/memory_pressure -S -l warn &
pressure_pid=$!
for attempt in $(seq 1 30); do
  if [ -f "$BADGR_CONNECT_DIR/admission.block" ]; then break; fi
  sleep 1
done
test -f "$BADGR_CONNECT_DIR/admission.block"
sudo kill "$pressure_pid" 2>/dev/null || true
wait "$pressure_pid" || true
pressure_pid=

connect resume
connect stop
status_has 'BADGR CONNECT: NOT RUNNING'
connect
await_active
connect uninstall
test ! -e "$BADGR_CONNECT_DIR/bin/badgrd"
