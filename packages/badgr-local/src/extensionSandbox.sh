#!/bin/sh
# Starts the extension child with NO network and NO view of the rest of the file system. Run only through `unshare`
# (new user, mount and network namespaces; see extensionHost.js). Arguments: ROOT NODE ARGS...
#   - a new network namespace has no interfaces: no internet, no localhost, no private network
#   - a new root holds only read-only copies of the system libraries, the folder of the node program and the files named in
#     ARGS, so no file-system socket (a local agent, a container runtime) exists to connect to
# The IPC channel to the parent is an inherited file descriptor and is unaffected by either.
set -e
ROOT="$1"; NODE="$2"; shift 2
mount -t tmpfs -o mode=755 tmpfs "$ROOT"
bindro() {
  [ -e "$1" ] || return 0
  if [ -d "$1" ]; then mkdir -p "$ROOT$1"; else mkdir -p "$ROOT$(dirname "$1")"; : > "$ROOT$1"; fi
  mount --rbind "$1" "$ROOT$1"
  mount -o remount,bind,ro "$ROOT$1" 2>/dev/null || true
}
for d in /usr /lib /lib64 /lib32 /bin /sbin; do bindro "$d"; done
bindro "$(dirname "$NODE")"
for f in "$@"; do case "$f" in /*) [ -f "$f" ] && bindro "$f" ;; esac; done
ENVBIN=$(command -v env)
cd "$ROOT"
exec chroot . "$ENVBIN" -i "NODE_CHANNEL_FD=$NODE_CHANNEL_FD" "NODE_CHANNEL_SERIALIZATION_MODE=${NODE_CHANNEL_SERIALIZATION_MODE:-json}" "$NODE" "$@"
