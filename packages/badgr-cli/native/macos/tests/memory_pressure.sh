#!/bin/bash
# Quick real-machine check of the memory-pressure acceptance step: under real memory pressure Connect must block new optional work (admission.block) and lift the block
# when the pressure ends. About 40 seconds. If the Mac is already under pressure it checks the blocking half (no root needed); on a calm Mac it simulates pressure
# with `memory_pressure`, which needs root, so it asks for your password once.
#   bash packages/badgr-cli/native/macos/tests/memory_pressure.sh
set -euo pipefail

native_dir="$(cd "$(dirname "$0")/.." && pwd)"
cli="$native_dir/../../src/badgr.js"
scratch="$(mktemp -d)"
export BADGR_CONNECT_DIR="$scratch/connect"
unset BADGR_API_KEY
pressure_pid=""
cleanup() {
  if [ -n "$pressure_pid" ]; then sudo kill "$pressure_pid" 2>/dev/null || true; fi
  node "$cli" connect uninstall >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT
connect() { node "$cli" connect "$@"; }
step() { printf '%s\n' "$*"; }

step "1/4 start Connect"
connect > /dev/null
for _ in $(seq 1 30); do
  connect status > "$scratch/status.log" 2>&1 || true
  if grep -q 'BADGR CONNECT: ACTIVE' "$scratch/status.log"; then break; fi
  sleep 1
done
grep -q 'BADGR CONNECT: ACTIVE' "$scratch/status.log" || { echo "FAIL: Connect did not become ACTIVE"; cat "$scratch/status.log"; exit 1; }

# The kernel's own pressure level (readable without root): 1 normal, 2 warn, 4 critical.
level="$(sysctl -n kern.memorystatus_vm_pressure_level)"
if [ "$level" != "1" ]; then
  # This Mac is ALREADY under real memory pressure (an 8 GB Mac with a browser and an editor open often is). Connect should be blocking optional work right now: that is the first half of
  # what this test checks, and it needs no simulation. Recovery cannot be tested until the pressure is gone.
  step "2/4 this Mac is already under memory pressure (kernel level $level): checking that Connect blocks optional work"
  blocked=0
  for _ in $(seq 1 30); do
    if [ -f "$BADGR_CONNECT_DIR/admission.block" ]; then blocked=1; break; fi
    sleep 1
  done
  [ "$blocked" = 1 ] || { echo "FAIL: the kernel reports memory pressure (level $level) but Connect never blocked optional work"; connect status | sed -n 1,16p; exit 1; }
  echo "PARTIAL PASS: Connect blocks optional work under real memory pressure (level $level)."
  echo "Not tested: recovery. Quit big apps (browser, editor) until 'sysctl -n kern.memorystatus_vm_pressure_level' prints 1, then run this again for the full check."
  exit 0
fi

sudo -v || { echo "FAIL: the full check needs sudo (memory_pressure requires root)"; exit 1; }

step "2/4 apply real memory pressure (about 30 seconds)"
sudo /usr/bin/memory_pressure -S -l warn > /dev/null 2>&1 &
pressure_pid=$!

step "3/4 wait for Connect to block new optional work"
blocked=0
for _ in $(seq 1 30); do
  if [ -f "$BADGR_CONNECT_DIR/admission.block" ]; then blocked=1; break; fi
  sleep 1
done
[ "$blocked" = 1 ] || { echo "FAIL: no admission.block within 30 s of memory pressure"; connect status | sed -n 1,16p; exit 1; }
echo "    blocked: new optional work is refused under memory pressure"

step "4/4 end the pressure; the block must lift"
sudo kill "$pressure_pid" 2>/dev/null || true
wait "$pressure_pid" 2>/dev/null || true
pressure_pid=""
lifted=0
for _ in $(seq 1 150); do
  if [ ! -f "$BADGR_CONNECT_DIR/admission.block" ]; then lifted=1; break; fi
  sleep 1
done
[ "$lifted" = 1 ] || { echo "FAIL: the block did not lift within 150 s after the pressure ended"; exit 1; }
echo "    lifted: work is accepted again"
echo "PASS: Connect blocks optional work under real memory pressure and recovers"
