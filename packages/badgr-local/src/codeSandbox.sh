#!/bin/sh
# Runs one program with NO network, NO view of the host file system and a fresh empty /tmp. Run only through `unshare` (new user,
# mount, network and pid namespaces; see builtin/local/sandbox.js). Arguments: ROOT CODEFILE DEST SECONDS VMEM_KB INTERPRETER ARGS...
#   - the new network namespace has no interfaces: no internet, no localhost, no private network
#   - the new root holds only read-only copies of the system libraries, the interpreter's folder and the code file (at DEST)
#   - the program is the only process of its pid namespace, so when it ends or is killed everything it started ends with it
set -e
ROOT="$1"; CODE="$2"; DEST="$3"; SEC="$4"; VMEM="$5"; shift 5
mount -t tmpfs -o mode=755 tmpfs "$ROOT"
bindro() {
  [ -e "$1" ] || return 0
  if [ -d "$1" ]; then mkdir -p "$ROOT$1"; else mkdir -p "$ROOT$(dirname "$1")"; : > "$ROOT$1"; fi
  mount --rbind "$1" "$ROOT$1"
  mount -o remount,bind,ro "$ROOT$1" 2>/dev/null || true
}
for d in /usr /lib /lib64 /lib32 /bin /sbin; do bindro "$d"; done
for f in /dev/null /dev/urandom /dev/zero; do bindro "$f"; done
bindro "$(dirname "$1")"
mkdir -p "$ROOT$(dirname "$DEST")" "$ROOT/tmp"
: > "$ROOT$DEST"
mount --bind "$CODE" "$ROOT$DEST"
mount -o remount,bind,ro "$ROOT$DEST" 2>/dev/null || true
mount -t tmpfs -o size=16m,mode=1777 tmpfs "$ROOT/tmp"
cd "$ROOT"
ulimit -t "$SEC" -f 16384 2>/dev/null || true
[ "$VMEM" -gt 0 ] && ulimit -v "$VMEM" 2>/dev/null || true
exec chroot . /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp LANG=C.UTF-8 /usr/bin/timeout -s KILL "$SEC" "$@"
