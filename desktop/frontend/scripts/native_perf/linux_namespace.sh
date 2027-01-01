#!/usr/bin/env bash
# Disposable CI namespaces only. Never run either desktop as root.
# No host firewall/interfaces are changed and no browser sandbox flag is weakened.
set -euo pipefail
SELF=$(readlink -f -- "$0")

if [[ ${1:-} == --inside ]]; then
  shift
  [[ $# -ge 11 && $(id -u) == 0 ]] || { echo 'isolated namespace setup requires root and expected arguments' >&2; exit 2; }
  host_net=$1; host_pid=$2; host_mnt=$3; uid=$4; gid=$5; username=$6; home=$7; runner_path=$8; python=$9; shift 9
  [[ $uid =~ ^[1-9][0-9]*$ && $gid =~ ^[0-9]+$ && $home == /* && $python == /* ]] ||
    { echo 'invalid non-root runner identity or interpreter' >&2; exit 2; }
  own_net=$(readlink /proc/self/ns/net)
  own_pid=$(readlink /proc/self/ns/pid)
  own_mnt=$(readlink /proc/self/ns/mnt)
  [[ $own_net != "$host_net" && $own_pid != "$host_pid" && $own_mnt != "$host_mnt" ]] ||
    { echo 'namespace separation unproved; do not touch any interface' >&2; exit 2; }
  # Exactly one interface (lo) may exist in the fresh isolated network namespace.
  # Never run the link command without verifying separation above.
  [[ $(ip -o link show | wc -l) == 1 ]] && ip link show dev lo >/dev/null ||
    { echo 'unexpected/missing isolated interface' >&2; exit 2; }
  ip link set dev lo up
  [[ $(ip -o link show | wc -l) == 1 ]] || { echo 'unexpected isolated interface appeared' >&2; exit 2; }
  if ip route show default | grep -q . || ip -6 route show default | grep -q .; then
    echo 'isolated namespace has a default route; refuse launch' >&2; exit 2
  fi
  # Mount propagation stays private. Hide the standard host IPC roots, not
  # merely the D-Bus directories: e.g. systemd-resolved also accepts DNS
  # requests through a filesystem socket under /run/systemd/resolve. The
  # new D-Bus session, X display and AT-SPI registry start as non-root.
  mount --make-rprivate /
  # Hide host X11/Unix sockets as well. Build inputs, code and final results
  # must live outside /tmp and /run; output is deliberately not hidden.
  mount -t tmpfs -o nosuid,nodev,mode=1777 tmpfs /tmp
  mkdir -m 1777 /tmp/.X11-unix
  mount -t tmpfs -o nosuid,nodev,noexec,mode=0755 tmpfs /run
  # /var/run aliases /run on the supported distro; also hide a real legacy
  # directory if present. Do not follow an unexpected symlink elsewhere.
  if [[ -L /var/run ]]; then
    [[ $(readlink -f /var/run) == /run ]] || { echo 'unexpected /var/run alias' >&2; exit 2; }
  elif [[ -d /var/run ]]; then
    mount -t tmpfs -o nosuid,nodev,noexec,mode=0755 tmpfs /var/run
  fi
  # Drop real/effective uid+gid, supplementary groups, inherited and ambient
  # capabilities. Do not use no-new-privs or disable setuid sandbox support;
  # the trusted desktop's ordinary native sandbox must remain functional.
  exec setpriv --reuid "$uid" --regid "$gid" --clear-groups --inh-caps=-all --ambient-caps=-all \
    env -i PATH="$runner_path" HOME="$home" USER="$username" LOGNAME="$username" \
      LANG=C.UTF-8 LC_ALL=C.UTF-8 \
      OB_PERF_HOST_NETNS="$host_net" OB_PERF_HOST_PIDNS="$host_pid" OB_PERF_HOST_MNTNS="$host_mnt" \
      OB_PERF_ISOLATED_NETNS="$own_net" OB_PERF_ISOLATED_PIDNS="$own_pid" OB_PERF_ISOLATED_MNTNS="$own_mnt" \
      /bin/bash "$SELF" --as-user "$python" "$@"
fi

if [[ ${1:-} == --as-user ]]; then
  shift
  python=$1; shift
  # Explicit preview-only mode uses a different report/runner and has no
  # legacy argument; all namespace, UID, mount and loopback checks are shared.
  script=benchmark.py
  if [[ ${1:-} == --wails-only ]]; then
    shift
    script=wails_only.py
  fi
  [[ $(id -u) != 0 && ${OB_PERF_HOST_NETNS:-} != "${OB_PERF_ISOLATED_NETNS:-}" &&
     $(readlink /proc/self/ns/net) == "${OB_PERF_ISOLATED_NETNS:-}" ]] ||
      { echo 'native runner non-root/namespace guard failed' >&2; exit 2; }
  runtime=$(mktemp -d /tmp/ob-perf-run.XXXXXXXX)
  mkdir -m 700 "$runtime"/{home,config,data,cache,state,xdg}
  export HOME="$runtime/home" XDG_CONFIG_HOME="$runtime/config" XDG_DATA_HOME="$runtime/data"     XDG_CACHE_HOME="$runtime/cache" XDG_STATE_HOME="$runtime/state" XDG_RUNTIME_DIR="$runtime/xdg"
  export GDK_BACKEND=x11 GDK_SCALE=1 GDK_DPI_SCALE=1 NO_AT_BRIDGE=0 GTK_A11Y=1
  # Namespace-private tmpfs is released with the namespace; no host deletion.
  # All desktop agents live in the disposable namespaces. No inherited
  # display, user bus, or host network is used. 96 DPI, same virtual screen.
  dbus-run-session -- xvfb-run -a -s '-screen 0 1920x1080x24 -dpi 96 -nolisten tcp' \
    /bin/bash -eu -c '
      openbox >/dev/null 2>&1 & wm=$!
      trap '"'"'if jobs -pr | grep -Fxq "$wm"; then kill "$wm" 2>/dev/null || true; fi; wait "$wm" 2>/dev/null || true'"'"' EXIT
      # Wait for the private window manager, not a personal desktop.
      for _ in $(seq 1 40); do wmctrl -m >/dev/null 2>&1 && break; sleep .2; done
      wmctrl -m >/dev/null
      exec_cmd=$1; shift
      "$exec_cmd" "$@"
    ' bash "$python" "$(dirname "$SELF")/$script" "$@" --isolated-egress-blocked
  exit $?
fi

# Public invocation: as ordinary non-root, on a dedicated Linux/x64 CI worker.
# Requires authorized sudo only for namespace creation and lo setup above.
mode=()
path_count=4
if [[ ${1:-} == --wails-only ]]; then
  shift
  mode=(--wails-only)
  path_count=3
fi
[[ $(id -u) != 0 && $# -ge $path_count && ${1:-} != --* ]] || {
  echo "usage: bash $SELF <legacy Browserapp> <preview> <fixture> <fresh out> [benchmark options]" >&2
  echo "   or: bash $SELF --wails-only <preview> <fixture> <fresh out> [preview-only options]" >&2
  exit 2
}
for command in sudo unshare setpriv ip dbus-run-session xvfb-run Xvfb wmctrl xdotool openbox; do
  command -v "$command" >/dev/null || { echo "required native isolation/runtime command unavailable: $command" >&2; exit 2; }
done
# Refuse any code/build/output that would disappear under the namespace-private
# /tmp and /run mounts. Resolve mode-specific positional paths before entering.
inputs=()
for ((i=0;i<path_count;i++)); do
  path=$(realpath -m -- "$1"); shift
  case "$path" in
    /tmp|/tmp/*|/run|/run/*|/var/run|/var/run/*) echo "native benchmark path cannot be under temporary isolated mount: $path" >&2; exit 2;;
  esac
  inputs+=("$path")
done
host_net=$(readlink /proc/self/ns/net)
host_pid=$(readlink /proc/self/ns/pid)
host_mnt=$(readlink /proc/self/ns/mnt)
python=${NATIVE_PERF_PYTHON:-/usr/bin/python3}
# New mount, PID, and network namespaces only; mounting /proc is scoped to
# this new mount namespace. Killing its init terminates only its own processes.
# No service or firewall changes on host. A failed setup never launches apps.
sudo -n unshare --net --mount --pid --fork --kill-child=KILL --mount-proc --propagation private \
  /bin/bash "$SELF" --inside "$host_net" "$host_pid" "$host_mnt" "$(id -u)" "$(id -g)" "$(id -un)" "$HOME" "$PATH" "$python" "${mode[@]}" "${inputs[@]}" "$@"
