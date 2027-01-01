//go:build linux && amd64

package integration_test

import (
	"errors"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

// All thresholds are conservative admission estimates, not a claim of the
// actual minimum browser footprint. Recheck remaining capacity before every
// start and during simultaneous observation; never spend reserve to reach N.
const (
	concurrencyMemoryReserve    = uint64(2 << 30)
	concurrencyMemoryPerProfile = uint64(768 << 20)
	concurrencyDiskReserve      = uint64(1 << 30)
	concurrencyDiskPerProfile   = uint64(320 << 20)
	concurrencyTaskReserve      = uint64(256)
	concurrencyTasksPerProfile  = uint64(128)
)

type concurrencyCapacity struct {
	HostMemoryTotal             uint64 `json:"hostMemoryTotal"`
	HostMemoryAvailable         uint64 `json:"hostMemoryAvailable"`
	MemoryHeadroom              uint64 `json:"memoryHeadroom"`
	CgroupMemoryCurrent         uint64 `json:"cgroupMemoryCurrent"`
	CgroupMemoryCurrentObserved bool   `json:"cgroupMemoryCurrentObserved"`
	PrivateDiskAvailable        uint64 `json:"privateDiskAvailable"`
	HostTasks                   uint64 `json:"hostTasks"`
	HostLoad1Milli              uint64 `json:"hostLoad1Milli"`
	CgroupTasksCurrent          uint64 `json:"cgroupTasksCurrent"`
	CgroupTasksCurrentObserved  bool   `json:"cgroupTasksCurrentObserved"`
	TaskHeadroom                uint64 `json:"taskHeadroom"`
	CPUMilliCores               uint64 `json:"cpuMilliCores"`
	CgroupV2Verified            bool   `json:"cgroupV2Verified"`
}
type concurrencyNeed struct {
	Memory        uint64 `json:"memory"`
	Disk          uint64 `json:"disk"`
	Tasks         uint64 `json:"tasks"`
	CPUMilliCores uint64 `json:"cpuMilliCores"`
}

func concurrencyRequirements(tier, remaining int) (concurrencyNeed, error) {
	if (tier != 5 && tier != 10 && tier != 20) || remaining < 0 || remaining > tier {
		return concurrencyNeed{}, errSharedCapacity
	}
	return concurrencyNeed{concurrencyMemoryReserve + uint64(remaining)*concurrencyMemoryPerProfile,
		concurrencyDiskReserve + uint64(remaining)*concurrencyDiskPerProfile,
		concurrencyTaskReserve + uint64(remaining)*concurrencyTasksPerProfile,
		uint64(max(2, (tier+3)/4)) * 1000}, nil
}
func concurrencyCapacityReason(h concurrencyCapacity, n concurrencyNeed) string {
	switch {
	case !h.CgroupV2Verified:
		return "capacity_unverified"
	case h.MemoryHeadroom < n.Memory:
		return "memory_headroom"
	case h.PrivateDiskAvailable < n.Disk:
		return "private_disk_headroom"
	case h.TaskHeadroom < n.Tasks:
		return "task_headroom"
	case h.CPUMilliCores < n.CPUMilliCores || h.HostLoad1Milli > h.CPUMilliCores*2:
		return "cpu_headroom"
	default:
		return ""
	}
}
func fixedUint(path string) (uint64, error) {
	raw, e := boundedReadShared(path, 256)
	if e != nil {
		return 0, e
	}
	return strconv.ParseUint(strings.TrimSpace(string(raw)), 10, 64)
}
func readConcurrencyCapacity(root string) (h concurrencyCapacity, err error) {
	raw, e := boundedReadShared("/proc/meminfo", 64<<10)
	if e != nil {
		return h, e
	}
	for _, line := range strings.Split(string(raw), "\n") {
		f := strings.Fields(line)
		if len(f) == 3 && f[2] == "kB" && (f[0] == "MemTotal:" || f[0] == "MemAvailable:") {
			n, e := strconv.ParseUint(f[1], 10, 64)
			if e != nil || n > math.MaxUint64/1024 {
				return h, errSharedCapacity
			}
			if f[0] == "MemTotal:" {
				h.HostMemoryTotal = n * 1024
			} else {
				h.HostMemoryAvailable = n * 1024
			}
		}
	}
	if h.HostMemoryAvailable == 0 || h.HostMemoryTotal < h.HostMemoryAvailable {
		return h, errSharedCapacity
	}
	h.MemoryHeadroom = h.HostMemoryAvailable
	var disk unix.Statfs_t
	if e = unix.Statfs(root, &disk); e != nil || disk.Type != unix.TMPFS_MAGIC || disk.Bsize <= 0 ||
		uint64(disk.Bavail) > math.MaxUint64/uint64(disk.Bsize) {
		return h, errSharedCapacity
	}
	h.PrivateDiskAvailable = uint64(disk.Bavail) * uint64(disk.Bsize)
	h.CPUMilliCores = uint64(min(runtime.NumCPU(), runtime.GOMAXPROCS(0))) * 1000
	load, e := boundedReadShared("/proc/loadavg", 256)
	if e != nil {
		return h, e
	}
	loadFields := strings.Fields(string(load))
	if len(loadFields) < 4 {
		return h, errSharedCapacity
	}
	loadOne, e := strconv.ParseFloat(loadFields[0], 64)
	if e != nil || math.IsNaN(loadOne) || math.IsInf(loadOne, 0) || loadOne < 0 || loadOne > 1000000 {
		return h, errSharedCapacity
	}
	h.HostLoad1Milli = uint64(loadOne * 1000)
	_, tasks, ok := strings.Cut(loadFields[3], "/")
	if !ok {
		return h, errSharedCapacity
	}
	h.HostTasks, e = strconv.ParseUint(tasks, 10, 64)
	if e != nil || h.HostTasks == 0 {
		return h, errSharedCapacity
	}
	global, e := fixedUint("/proc/sys/kernel/threads-max")
	if e != nil || global <= h.HostTasks {
		return h, errSharedCapacity
	}
	pidmax, e := fixedUint("/proc/sys/kernel/pid_max")
	if e != nil || pidmax <= h.HostTasks {
		return h, errSharedCapacity
	}
	h.TaskHeadroom = min(global, pidmax) - h.HostTasks
	// The per-UID actual task count might include hidden host-side tasks;
	// subtract all observed global tasks as a conservative upper bound.
	var limit unix.Rlimit
	if e = unix.Getrlimit(unix.RLIMIT_NPROC, &limit); e != nil {
		return h, e
	}
	if limit.Cur != unix.RLIM_INFINITY {
		if limit.Cur <= h.HostTasks {
			h.TaskHeadroom = 0
		} else {
			h.TaskHeadroom = min(h.TaskHeadroom, limit.Cur-h.HostTasks)
		}
	}
	raw, e = boundedReadShared("/proc/self/cgroup", 16<<10)
	if e != nil {
		return h, e
	}
	path := ""
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(line, "0::") {
			path = strings.TrimPrefix(line, "0::")
			break
		}
	}
	const base = "/sys/fs/cgroup"
	var cfs unix.Statfs_t
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || unix.Statfs(base, &cfs) != nil || cfs.Type != unix.CGROUP2_SUPER_MAGIC {
		return h, errSharedCapacity
	}
	dir := filepath.Join(base, path)
	if dir != base && !sharedPathWithin(base, dir) {
		return h, errSharedCapacity
	}
	for node := dir; ; node = filepath.Dir(node) {
		for _, kind := range []string{"memory", "pids"} {
			maximum, me := boundedReadShared(filepath.Join(node, kind+".max"), 128)
			current, ce := fixedUint(filepath.Join(node, kind+".current"))
			if me != nil || ce != nil {
				if node == base && errors.Is(me, os.ErrNotExist) && errors.Is(ce, os.ErrNotExist) {
					continue
				}
				return h, errSharedCapacity
			}
			if kind == "memory" && !h.CgroupMemoryCurrentObserved {
				h.CgroupMemoryCurrent = current
				h.CgroupMemoryCurrentObserved = true
			}
			if kind == "pids" && !h.CgroupTasksCurrentObserved {
				h.CgroupTasksCurrent = current
				h.CgroupTasksCurrentObserved = true
			}
			maxStr := strings.TrimSpace(string(maximum))
			if maxStr != "max" {
				n, e := strconv.ParseUint(maxStr, 10, 64)
				if e != nil {
					return h, e
				}
				remaining := uint64(0)
				if current < n {
					remaining = n - current
				}
				if kind == "memory" {
					h.MemoryHeadroom = min(h.MemoryHeadroom, remaining)
				} else {
					h.TaskHeadroom = min(h.TaskHeadroom, remaining)
				}
			}
		}
		raw, e := boundedReadShared(filepath.Join(node, "cpu.max"), 128)
		if e != nil {
			if node != base || !errors.Is(e, os.ErrNotExist) {
				return h, e
			}
		} else {
			f := strings.Fields(string(raw))
			if len(f) != 2 {
				return h, errSharedCapacity
			}
			period, e := strconv.ParseUint(f[1], 10, 64)
			if e != nil || period == 0 {
				return h, errSharedCapacity
			}
			if f[0] != "max" {
				q, e := strconv.ParseUint(f[0], 10, 64)
				if e != nil || q > math.MaxUint64/1000 {
					return h, errSharedCapacity
				}
				h.CPUMilliCores = min(h.CPUMilliCores, q*1000/period)
			}
		}
		if node == base {
			break
		}
	}
	h.CgroupV2Verified = true
	return h, nil
}
