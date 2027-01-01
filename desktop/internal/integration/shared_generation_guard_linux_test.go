//go:build linux && amd64

package integration_test

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	sharedPrepDiskMinimum    = uint64(16 << 30)
	sharedRuntimeDiskMinimum = uint64(2 << 30)
)

var (
	errSharedIsolation = errors.New("shared-generation runtime isolation unproved")
	errSharedCapacity  = errors.New("disposable shared-generation capacity insufficient")
	sharedHex40        = regexp.MustCompile(`^[0-9a-f]{40}$`)
	sharedHex64        = regexp.MustCompile(`^[0-9a-f]{64}$`)
	sharedDisplay      = regexp.MustCompile(`^:[0-9]{1,5}(\.0)?$`)
)

type sharedNS struct {
	kind, host, isolated, observed string
}
type sharedInterface struct {
	name         string
	up, loopback bool
	addresses    []string
}
type sharedMount struct{ path, device string }
type sharedIsolationSnapshot struct {
	namespaces                   []sharedNS
	uid, euid                    int
	groups                       []int
	capabilities                 map[string]string
	interfaces                   []sharedInterface
	defaultRoute4, defaultRoute6 bool
	mounts                       []sharedMount
	mountInfo                    []string
	runtimePrivate               bool
}

func boundedReadShared(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > limit {
		return nil, errSharedIsolation
	}
	return raw, nil
}

func sharedTmpfsMount(path, device string, lines []string) bool {
	for _, line := range lines {
		left, right, ok := strings.Cut(line, " - ")
		fields, fst := strings.Fields(left), strings.Fields(right)
		if ok && len(fields) >= 6 && len(fst) > 0 && fields[2] == device && fields[4] == path && fst[0] == "tmpfs" {
			return true
		}
	}
	return false
}

// Check the actual observed namespace identities, not just an attestation
// variable. No test sends a packet to an external host.
func verifySharedIsolation(s sharedIsolationSnapshot) error {
	if s.uid <= 0 || s.uid != s.euid || len(s.groups) != 0 || !s.runtimePrivate || s.defaultRoute4 || s.defaultRoute6 {
		return errSharedIsolation
	}
	if len(s.namespaces) != 3 || len(s.interfaces) != 1 {
		return errSharedIsolation
	}
	kinds := map[string]bool{}
	for _, n := range s.namespaces {
		if n.kind != "net" && n.kind != "pid" && n.kind != "mnt" || kinds[n.kind] {
			return errSharedIsolation
		}
		kinds[n.kind] = true
		pattern := regexp.MustCompile(`^` + n.kind + `:\[[0-9]+\]$`)
		if !pattern.MatchString(n.host) || !pattern.MatchString(n.isolated) || !pattern.MatchString(n.observed) || n.host == n.isolated || n.isolated != n.observed {
			return errSharedIsolation
		}
	}
	for _, cap := range []string{"CapEff", "CapAmb", "CapInh", "CapPrm"} {
		v, err := strconv.ParseUint(strings.TrimSpace(s.capabilities[cap]), 16, 64)
		if err != nil || v != 0 {
			return errSharedIsolation
		}
	}
	in := s.interfaces[0]
	if in.name != "lo" || !in.up || !in.loopback || len(in.addresses) == 0 {
		return errSharedIsolation
	}
	ipv4 := false
	for _, raw := range in.addresses {
		ip, _, err := net.ParseCIDR(raw)
		if err != nil || !ip.IsLoopback() {
			return errSharedIsolation
		}
		if ip.To4() != nil {
			ipv4 = true
		}
	}
	if !ipv4 {
		return errSharedIsolation
	}
	mounts := map[string]bool{}
	for _, m := range s.mounts {
		if (m.path != "/tmp" && m.path != "/run" && m.path != "/var/run") || mounts[m.path] || !sharedTmpfsMount(m.path, m.device, s.mountInfo) {
			return errSharedIsolation
		}
		mounts[m.path] = true
	}
	if !mounts["/tmp"] || !mounts["/run"] {
		return errSharedIsolation
	}
	return nil
}

func privateSharedDir(path string) bool {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return false
	}
	fi, err := os.Lstat(path)
	if err != nil || !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 || fi.Mode().Perm() != 0700 {
		return false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || int(st.Uid) != os.Getuid() {
		return false
	}
	canonical, err := filepath.EvalSymlinks(path)
	return err == nil && canonical == path
}

func sharedPathWithin(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != "." && rel != ".." && !filepath.IsAbs(rel) && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// The new fixed short-mode tests require both the existing approved runtime
// opt-in and their exact Go test selector. Do not inject extra OPENBROWSER_
// environment variables into browser launch or expand the guard allowlist.
func fixedSharedShortSelector(value, name string) bool {
	switch name {
	case "TestLiveWebsiteAppearance", "TestLiveNativeAbnormalExitRecovery", "TestLiveNativeTabs":
		return value == "^"+name+"$"
	default:
		return false
	}
}
func sharedShortModeSelected(name string) bool {
	f := flag.Lookup("test.run")
	return os.Getenv("OPENBROWSER_SHARED_GEN_RUNTIME") == "1" && f != nil && fixedSharedShortSelector(f.Value.String(), name)
}

func sharedEnvironmentPrivate() bool {
	base := os.Getenv("OB_SHARED_PRIVATE_RUNTIME")
	if filepath.Dir(base) != "/tmp" || !strings.HasPrefix(filepath.Base(base), "ob-shared-run.") || !privateSharedDir(base) {
		return false
	}
	for env, leaf := range map[string]string{
		"HOME": "home", "XDG_CONFIG_HOME": "config", "XDG_DATA_HOME": "data", "XDG_CACHE_HOME": "cache",
		"XDG_STATE_HOME": "state", "XDG_RUNTIME_DIR": "xdg", "TMPDIR": "tmp",
	} {
		expected := filepath.Join(base, leaf)
		if os.Getenv(env) != expected || !privateSharedDir(expected) {
			return false
		}
	}
	if !sharedDisplay.MatchString(os.Getenv("DISPLAY")) {
		return false
	}
	// The only session bus/display auth inherited by the browser belongs to
	// this disposable tmpfs. No connected desktop's X/D-Bus address.
	bus := os.Getenv("DBUS_SESSION_BUS_ADDRESS")
	if !(strings.HasPrefix(bus, "unix:path=/tmp/") || strings.HasPrefix(bus, "unix:abstract=/tmp/")) || strings.ContainsAny(bus, ";\r\n") {
		return false
	}
	auth := os.Getenv("XAUTHORITY")
	if !sharedPathWithin("/tmp", auth) {
		return false
	}
	resolved, err := filepath.EvalSymlinks(auth)
	if err != nil || !sharedPathWithin("/tmp", resolved) {
		return false
	}
	fi, err := os.Lstat(auth)
	if err != nil || !fi.Mode().IsRegular() || fi.Mode()&os.ModeSymlink != 0 {
		return false
	}
	for _, env := range os.Environ() {
		key, _, _ := strings.Cut(env, "=")
		upper := strings.ToUpper(key)
		if strings.HasPrefix(upper, "OPENBROWSER_") || strings.HasPrefix(upper, "WEBKIT_") || strings.HasPrefix(upper, "ELECTRON_") || strings.HasPrefix(upper, "WEBVIEW2_") || strings.HasPrefix(upper, "CHROME_") || strings.HasPrefix(upper, "CHROMIUM_") || strings.HasPrefix(upper, "MOZ_") ||
			upper == "HTTP_PROXY" || upper == "HTTPS_PROXY" || upper == "ALL_PROXY" || upper == "NO_PROXY" || upper == "LD_PRELOAD" || upper == "LD_LIBRARY_PATH" || upper == "NODE_OPTIONS" || upper == "NODE_PATH" {
			// Only the explicit test opt-ins/root/commit are admitted, never
			// arbitrary app settings or browser startup options.
			switch key {
			case "OPENBROWSER_SHARED_GEN_RUNTIME", "OPENBROWSER_SHARED_GEN_ALLOW_PINNED_BETA", "OPENBROWSER_SHARED_GEN_ROOT", "OPENBROWSER_SHARED_GEN_REPORT", "OPENBROWSER_SHARED_GEN_COMMIT":
			default:
				return false
			}
		}
	}
	return true
}

func sharedReadDefaultRoute(ctx context.Context, family string) (bool, error) {
	// Fixed, read-only netlink queries against the private namespace, not a
	// packet probe and not an arbitrary command supplied by the caller.
	path, err := exec.LookPath("ip")
	if err != nil {
		return false, errSharedIsolation
	}
	path, err = filepath.EvalSymlinks(path)
	if err != nil || !(path == "/usr/sbin/ip" || path == "/usr/bin/ip" || path == "/sbin/ip" || path == "/bin/ip") {
		return false, errSharedIsolation
	}
	query, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(query, path, family, "route", "show", "default").Output()
	if err != nil {
		return false, errSharedIsolation
	}
	return len(strings.TrimSpace(string(out))) != 0, nil
}

func collectSharedIsolation(ctx context.Context) (sharedIsolationSnapshot, error) {
	var s sharedIsolationSnapshot
	if err := ctx.Err(); err != nil {
		return s, err
	}
	s.uid, s.euid = os.Getuid(), os.Geteuid()
	groups, err := os.Getgroups()
	if err != nil {
		return s, err
	}
	s.groups = groups
	s.runtimePrivate = sharedEnvironmentPrivate()
	for _, kind := range []string{"net", "pid", "mnt"} {
		actual, err := os.Readlink("/proc/self/ns/" + kind)
		if err != nil {
			return s, err
		}
		key := strings.ToUpper(kind) + "NS"
		s.namespaces = append(s.namespaces, sharedNS{kind, os.Getenv("OB_SHARED_HOST_" + key), os.Getenv("OB_SHARED_ISOLATED_" + key), actual})
	}
	status, err := boundedReadShared("/proc/self/status", 1<<20)
	if err != nil {
		return s, err
	}
	s.capabilities = map[string]string{}
	for _, line := range strings.Split(string(status), "\n") {
		key, val, ok := strings.Cut(line, ":")
		if ok && strings.HasPrefix(key, "Cap") {
			s.capabilities[key] = strings.TrimSpace(val)
		}
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		return s, err
	}
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil {
			return s, err
		}
		observed := sharedInterface{name: iface.Name, up: iface.Flags&net.FlagUp != 0, loopback: iface.Flags&net.FlagLoopback != 0}
		for _, a := range addrs {
			observed.addresses = append(observed.addresses, a.String())
		}
		s.interfaces = append(s.interfaces, observed)
	}
	s.defaultRoute4, err = sharedReadDefaultRoute(ctx, "-4")
	if err != nil {
		return s, err
	}
	s.defaultRoute6, err = sharedReadDefaultRoute(ctx, "-6")
	if err != nil {
		return s, err
	}
	mounts, err := boundedReadShared("/proc/self/mountinfo", 2<<20)
	if err != nil {
		return s, err
	}
	s.mountInfo = strings.Split(string(mounts), "\n")
	paths := []string{"/tmp", "/run"}
	fi, err := os.Lstat("/var/run")
	if err != nil {
		return s, err
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		resolved, err := filepath.EvalSymlinks("/var/run")
		if err != nil || resolved != "/run" {
			return s, errSharedIsolation
		}
	} else if fi.IsDir() {
		paths = append(paths, "/var/run")
	} else {
		return s, errSharedIsolation
	}
	for _, path := range paths {
		fi, err := os.Stat(path)
		if err != nil {
			return s, err
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok {
			return s, errSharedIsolation
		}
		s.mounts = append(s.mounts, sharedMount{path, fmt.Sprintf("%d:%d", unix.Major(st.Dev), unix.Minor(st.Dev))})
	}
	return s, nil
}

func guardSharedIsolation(ctx context.Context) error {
	s, err := collectSharedIsolation(ctx)
	if err != nil {
		return errSharedIsolation
	}
	return verifySharedIsolation(s)
}

func sharedDiskAtLeast(path string, required uint64) error {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil || st.Bsize <= 0 {
		return errSharedCapacity
	}
	// Division avoids an overflowing multiplication of filesystem counters.
	blocks := required / uint64(st.Bsize)
	if required%uint64(st.Bsize) != 0 {
		blocks++
	}
	if st.Bavail < blocks {
		return errSharedCapacity
	}
	return nil
}
