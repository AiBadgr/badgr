#!/bin/bash
# Measures the real resource use of Badgr Connect on a Mac. Nothing here is an estimate.
# Usage: native/macos/bench.sh [seconds]   (default 600 = the locked 10 minute window)
# Run it while the Mac is otherwise idle and `badgr connect` is active.
set -u
SECS="${1:-600}"
DIR="${BADGR_CONNECT_DIR:-$HOME/.badgr/connect}"
pids() { pgrep -f "$DIR/bin/badgrd" | tr '\n' ' '; }
cputime() { # cumulative CPU seconds of all badgrd processes
  for p in $(pids); do ps -o cputime= -p "$p"; done | awk -F'[:.]' '{ s += $1*60 + $2 + $3/100 } END { printf "%.2f", s }'
}
rss_kb() { for p in $(pids); do ps -o rss= -p "$p"; done | awk '{ s += $1 } END { print s+0 }'; }

[ -n "$(pids)" ] || { echo "Connect is not running. Start it with: badgr connect"; exit 1; }
start_cpu=$(cputime); peak=0; samples=0; total=0
end=$((SECONDS + SECS))
while [ $SECONDS -lt $end ]; do
  r=$(rss_kb); [ "$r" -gt "$peak" ] && peak=$r
  total=$((total + r)); samples=$((samples + 1)); sleep 5
done
end_cpu=$(cputime)
avg_cpu=$(awk -v a="$start_cpu" -v b="$end_cpu" -v s="$SECS" 'BEGIN { printf "%.3f", (b - a) / s * 100 }')
log_bytes=$(cat "$DIR"/events.log "$DIR"/events.log.1 2>/dev/null | wc -c | tr -d ' ')
net=$(lsof -nP -i -a -p "$(pids | tr ' ' ',' | sed 's/,$//')" 2>/dev/null | tail -n +2 | wc -l | tr -d ' ')
echo "window_seconds:           $SECS"
echo "processes_measured:       $(pids | wc -w | tr -d ' ')"
echo "peak_combined_rss_mb:     $(awk -v k=$peak 'BEGIN { printf "%.2f", k/1024 }')"
echo "mean_combined_rss_mb:     $(awk -v t=$total -v n=$samples 'BEGIN { printf "%.2f", t/n/1024 }')"
echo "average_cpu_percent:      $avg_cpu"
echo "log_storage_bytes:        $log_bytes (limit 5242880)"
echo "open_network_sockets:     $net"
