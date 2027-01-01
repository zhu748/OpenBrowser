#!/usr/bin/env bash
# Only the exact precompiled, prepared Camoucat lifecycle test on a disposable
# non-root Linux x64 runner. No general command path, connected runtime, browser
# flags, host networking changes, or native-sandbox bypass.
set -euo pipefail
SELF=$(readlink -f -- "$0")

die(){ echo "$1" >&2; exit 2; }

check_root(){
  local root=$1 commit=$2
  [[ "$root" == /* && "$root" == "$(realpath -e -- "$root")" &&
     $(basename -- "$root") == ob-shared-generation-* && ! -L "$root" &&
     "$commit" =~ ^[0-9a-f]{40}$ ]] || die 'invalid dedicated shared-generation root or commit'
  case "$root" in /tmp|/tmp/*|/run|/run/*|/var/run|/var/run/*) die 'runtime inputs must be outside isolated temporary mounts';; esac
  [[ -d "$root" && $(stat -c %a -- "$root") == 700 ]] || die 'private shared-generation root not verified'
  for relative in bin prepared reports; do
    [[ -d "$root/$relative" && ! -L "$root/$relative" &&
       $(stat -c %a -- "$root/$relative") == 700 ]] || die 'private shared-generation directory missing'
  done
  local binary="$root/bin/shared-generation.test"
  [[ -f "$binary" && -x "$binary" && ! -L "$binary" &&
     -f "$root/prepared/shared-prepared.json" && ! -L "$root/prepared/shared-prepared.json" ]] ||
    die 'exact precompiled test and prepared receipt required'
}

if [[ ${1:-} == --inside ]]; then
  shift
  [[ $# == 10 && $(id -u) == 0 ]] || die 'isolated shared-generation setup requires root and fixed arguments'
  host_net=$1; host_pid=$2; host_mnt=$3; uid=$4; gid=$5; username=$6; root=$7; commit=$8; binary_sha=$9; mode=${10}
  [[ "$mode" == ordinary || "$mode" == repeat || "$mode" == soak8 || "$mode" == soak24 || "$mode" == appearance || "$mode" == abnormal-exit || "$mode" == tabs ]] || die 'invalid fixed test mode'
  [[ "$uid" =~ ^[1-9][0-9]*$ && "$gid" =~ ^[0-9]+$ && "$binary_sha" =~ ^[0-9a-f]{64}$ ]] ||
    die 'invalid non-root runner identity or binary digest'
  check_root "$root" "$commit"
  own_net=$(readlink /proc/self/ns/net)
  own_pid=$(readlink /proc/self/ns/pid)
  own_mnt=$(readlink /proc/self/ns/mnt)
  [[ $host_net =~ ^net:\[[0-9]+\]$ && $host_pid =~ ^pid:\[[0-9]+\]$ && $host_mnt =~ ^mnt:\[[0-9]+\]$ &&
     $own_net =~ ^net:\[[0-9]+\]$ && $own_pid =~ ^pid:\[[0-9]+\]$ && $own_mnt =~ ^mnt:\[[0-9]+\]$ &&
     $own_net != "$host_net" && $own_pid != "$host_pid" && $own_mnt != "$host_mnt" ]] ||
    die 'namespace separation not demonstrated; refusing any interface change'
  [[ $(ip -o link show | wc -l) == 1 ]] && ip link show dev lo >/dev/null ||
    die 'isolated namespace has unexpected interfaces'
  ip link set dev lo up
  [[ $(ip -o link show | wc -l) == 1 ]] || die 'unexpected isolated interface appeared'
  route4=$(ip -4 route show default) || die 'could not observe isolated IPv4 routes'
  route6=$(ip -6 route show default) || die 'could not observe isolated IPv6 routes'
  [[ -z "$route4" && -z "$route6" ]] || die 'isolated namespace has a default route'
  # Same scope and no weakening as the native performance namespace: only
  # private mount propagation and IPC roots, never host mounts/firewall.
  mount --make-rprivate /
  mount -t tmpfs -o nosuid,nodev,mode=1777 tmpfs /tmp
  mkdir -m 1777 /tmp/.X11-unix
  mount -t tmpfs -o nosuid,nodev,noexec,mode=0755 tmpfs /run
  if [[ -L /var/run ]]; then
    [[ $(readlink -f /var/run) == /run ]] || die 'unexpected /var/run alias'
  elif [[ -d /var/run ]]; then
    mount -t tmpfs -o nosuid,nodev,noexec,mode=0755 tmpfs /var/run
  else
    die 'unable to verify system IPC root'
  fi
  exec setpriv --reuid "$uid" --regid "$gid" --clear-groups --inh-caps=-all --ambient-caps=-all \
    env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin USER="$username" LOGNAME="$username" LANG=C.UTF-8 LC_ALL=C.UTF-8 \
      OB_SHARED_HOST_NETNS="$host_net" OB_SHARED_HOST_PIDNS="$host_pid" OB_SHARED_HOST_MNTNS="$host_mnt" \
      OB_SHARED_ISOLATED_NETNS="$own_net" OB_SHARED_ISOLATED_PIDNS="$own_pid" OB_SHARED_ISOLATED_MNTNS="$own_mnt" \
      /bin/bash "$SELF" --as-user "$root" "$commit" "$binary_sha" "$mode"
fi

if [[ ${1:-} == --as-user ]]; then
  shift
  [[ $# == 4 && $(id -u) != 0 && ${OB_SHARED_HOST_NETNS:-} != "${OB_SHARED_ISOLATED_NETNS:-}" &&
     $(readlink /proc/self/ns/net) == "${OB_SHARED_ISOLATED_NETNS:-}" ]] ||
    die 'shared-generation non-root namespace setup failed'
  root=$1; commit=$2; binary_sha=$3; mode=$4
  [[ "$mode" == ordinary || "$mode" == repeat || "$mode" == soak8 || "$mode" == soak24 || "$mode" == appearance || "$mode" == abnormal-exit || "$mode" == tabs ]] || die 'invalid fixed test mode'
  check_root "$root" "$commit"
  [[ $(stat -c %u -- "$root") == "$(id -u)" && $(sha256sum -- "$root/bin/shared-generation.test" | cut -d ' ' -f1) == "$binary_sha" ]] ||
    die 'prepared test ownership or exact binary digest changed'
  runtime=$(mktemp -d /tmp/ob-shared-run.XXXXXXXX)
  mkdir -m 700 "$runtime"/{home,config,data,cache,state,xdg,tmp}
  export OB_SHARED_PRIVATE_RUNTIME="$runtime"
  export HOME="$runtime/home" XDG_CONFIG_HOME="$runtime/config" XDG_DATA_HOME="$runtime/data" \
    XDG_CACHE_HOME="$runtime/cache" XDG_STATE_HOME="$runtime/state" XDG_RUNTIME_DIR="$runtime/xdg" TMPDIR="$runtime/tmp"
  export OPENBROWSER_SHARED_GEN_RUNTIME=1 OPENBROWSER_SHARED_GEN_ALLOW_PINNED_BETA=1 \
    OPENBROWSER_SHARED_GEN_ROOT="$root/prepared" OPENBROWSER_SHARED_GEN_REPORT="$root/reports" OPENBROWSER_SHARED_GEN_COMMIT="$commit"
  # Fixed test binary and test selector; no user-supplied command, URL,
  # browser argument or headless mode. Only the explicit appearance and tabs modes use
  # fixed native accessibility actions against disposable windows. The test checks
  # the actual namespace/route/IPC/capability state again before every phase.
  # Every optional mode has a fixed selector and bounded deadline; the
  # ordinary selector/deadline remain identical. Soak is dedicated-host only.
  selector='^TestLiveSharedGeneration$'
  deadline=5m
  case "$mode" in
    repeat) selector='^TestLiveSharedGenerationRepeated$'; deadline=47m ;;
    soak8) selector='^TestLiveSharedGenerationSoak8Hours$'; deadline=8h5m ;;
    abnormal-exit) selector='^TestLiveNativeAbnormalExitRecovery$'; deadline=4m ;;
    tabs) selector='^TestLiveNativeTabs$'; deadline=5m ;;
    appearance) selector='^TestLiveWebsiteAppearance$'; deadline=6m ;;
    soak24) selector='^TestLiveSharedGenerationSoak24Hours$'; deadline=24h5m ;;
  esac
  exec dbus-run-session -- xvfb-run -a -s '-screen 0 1920x1080x24 -dpi 96 -nolisten tcp' \
    "$root/bin/shared-generation.test" -test.run "$selector" -test.count=1 -test.timeout="$deadline" -test.v
fi

# Public entrypoint accepts one dedicated runner root and the exact commit,
# not an arbitrary program or a path to an installed/user profile.
[[ $(id -u) != 0 && $(uname -m) == x86_64 && ( $# == 2 || ( $# == 3 && ( ${3:-} == repeat || ${3:-} == soak8 || ${3:-} == soak24 || ${3:-} == appearance || ${3:-} == abnormal-exit || ${3:-} == tabs ) ) ) ]] ||
  die 'usage: non-root Linux x64 shared_generation_namespace.sh <dedicated prepared runner root> <preview commit> [repeat|soak8|soak24|appearance|abnormal-exit|tabs]'
root=$1; commit=$2; mode=${3:-ordinary}
check_root "$root" "$commit"
[[ $(stat -c %u -- "$root") == "$(id -u)" ]] || die 'disposable workspace not owned by runner'
for command in sudo unshare setpriv ip dbus-run-session xvfb-run Xvfb sha256sum; do
  command -v "$command" >/dev/null || die "required disposable isolation helper unavailable: $command"
done
binary_sha=$(sha256sum -- "$root/bin/shared-generation.test" | cut -d ' ' -f1)
[[ "$binary_sha" =~ ^[0-9a-f]{64}$ ]] || die 'test binary hash unavailable'
host_net=$(readlink /proc/self/ns/net)
host_pid=$(readlink /proc/self/ns/pid)
host_mnt=$(readlink /proc/self/ns/mnt)
# Namespace init teardown is bounded by CI and the fixed Go test timeout.
# Only the test's private PID namespace dies; no other runner processes.
sudo -n unshare --net --mount --pid --fork --kill-child=KILL --mount-proc --propagation private \
  /bin/bash "$SELF" --inside "$host_net" "$host_pid" "$host_mnt" "$(id -u)" "$(id -g)" "$(id -un)" "$root" "$commit" "$binary_sha" "$mode"
