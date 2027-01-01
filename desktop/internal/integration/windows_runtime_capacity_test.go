//go:build windows && amd64

package integration_test

import (
	"encoding/json"
	"errors"
	"math"
	"math/bits"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Read-only, native Win64 resource measurements for a future *isolated*
// Chromium concurrency harness. This test observes only its own process and
// host/job capacity: no browser, credential, packet, firewall or OS mutation.
var (
	winKernel        = windows.NewLazySystemDLL("kernel32.dll")
	winPSAPI         = windows.NewLazySystemDLL("psapi.dll")
	winGlobalMemory  = winKernel.NewProc("GlobalMemoryStatusEx")
	winAffinity      = winKernel.NewProc("GetProcessAffinityMask")
	winInJob         = winKernel.NewProc("IsProcessInJob")
	winPerformance   = winPSAPI.NewProc("GetPerformanceInfo")
	winProcessMemory = winPSAPI.NewProc("GetProcessMemoryInfo")
	errWinCapacity   = errors.New("Windows resource observation unconfirmed")
)

type winMemoryStatus struct {
	Length, Load                                                                                         uint32
	TotalPhys, AvailPhys, TotalPageFile, AvailPageFile, TotalVirtual, AvailVirtual, AvailExtendedVirtual uint64
}
type winPerformanceInfo struct {
	Size                                                                                                                                    uint32
	CommitTotal, CommitLimit, CommitPeak, PhysicalTotal, PhysicalAvailable, SystemCache, KernelTotal, KernelPaged, KernelNonpaged, PageSize uintptr
	HandleCount, ProcessCount, ThreadCount                                                                                                  uint32
}
type winJobAccounting struct {
	TotalUserTime, TotalKernelTime, ThisPeriodUserTime, ThisPeriodKernelTime       int64
	TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses uint32
}
type winJobCPU struct{ Flags, Rate uint32 }
type winProcessMemoryInfo struct {
	Size, PageFaultCount                                                                                                                                     uint32
	PeakWorkingSet, WorkingSet, QuotaPeakPagedPool, QuotaPagedPool, QuotaPeakNonpagedPool, QuotaNonpagedPool, PagefileUsage, PeakPagefileUsage, PrivateUsage uintptr
}

type winCapacityObservation struct {
	PhysicalTotal               uint64 `json:"physicalTotal"`
	PhysicalAvailable           uint64 `json:"physicalAvailable"`
	CommitTotal                 uint64 `json:"commitTotal"`
	CommitLimit                 uint64 `json:"commitLimit"`
	ProcessCommitAvailable      uint64 `json:"processCommitAvailable"`
	CommitHeadroom              uint64 `json:"commitHeadroom"`
	DiskAvailable               uint64 `json:"diskAvailable"`
	SystemProcesses             uint32 `json:"systemProcesses"`
	SystemThreads               uint32 `json:"systemThreads"`
	SystemHandles               uint32 `json:"systemHandles"`
	AffinityCPUs                int    `json:"affinityCpus"`
	GoUsableCPUs                int    `json:"goUsableCpus"`
	CPUMilliCores               uint64 `json:"cpuMilliCores"`
	InJob                       bool   `json:"inJob"`
	ImmediateJobObserved        bool   `json:"immediateJobObserved"`
	ImmediateJobLimitFlags      uint32 `json:"immediateJobLimitFlags"`
	ImmediateJobActiveProcesses uint32 `json:"immediateJobActiveProcesses"`
	ImmediateJobProcessLimit    uint32 `json:"immediateJobProcessLimit"`
	ImmediateJobMemoryLimit     uint64 `json:"immediateJobMemoryLimit"`
	ImmediateJobPeakMemory      uint64 `json:"immediateJobPeakMemory"`
	ImmediateProcessMemoryLimit uint64 `json:"immediateProcessMemoryLimit"`
	ImmediateJobCPURateFlags    uint32 `json:"immediateJobCpuRateFlags"`
	ImmediateJobCPURateValue    uint32 `json:"immediateJobCpuRateValue"`
}
type winCapacityNeed struct {
	Physical       uint64 `json:"physical"`
	Commit         uint64 `json:"commit"`
	Disk           uint64 `json:"disk"`
	CPUMilliCores  uint64 `json:"cpuMilliCores"`
	ProcessReserve uint32 `json:"processReserve"`
	ThreadReserve  uint32 `json:"threadReserve"`
}
type winCapacityTier struct {
	RequestedProfiles       int             `json:"requestedProfiles"`
	Required                winCapacityNeed `json:"required"`
	ResourceAssessment      string          `json:"resourceAssessment"`
	BrowserLaunchAuthorized bool            `json:"browserLaunchAuthorized"`
}

const (
	winMemoryPerProfile = uint64(768 << 20)
	winCommitPerProfile = uint64(1 << 30)
)

func winCapacityNeedFor(tier int) (winCapacityNeed, error) {
	if tier != 5 && tier != 10 && tier != 20 {
		return winCapacityNeed{}, errWinCapacity
	}
	return winCapacityNeed{
		Physical:       (2 << 30) + uint64(tier)*winMemoryPerProfile,
		Commit:         (2 << 30) + uint64(tier)*winCommitPerProfile,
		Disk:           (1 << 30) + uint64(tier)*(320<<20),
		CPUMilliCores:  uint64(max(2, (tier+3)/4)) * 1000,
		ProcessReserve: 64 + uint32(tier)*16, ThreadReserve: 256 + uint32(tier)*128,
	}, nil
}
func winResourceAssessment(c winCapacityObservation, n winCapacityNeed) string {
	switch {
	case c.PhysicalAvailable < n.Physical:
		return "physical_memory_headroom"
	case c.CommitHeadroom < n.Commit:
		return "commit_headroom"
	case c.DiskAvailable < n.Disk:
		return "disk_headroom"
	case c.CPUMilliCores < n.CPUMilliCores:
		return "cpu_headroom"
	case c.InJob && !c.ImmediateJobObserved:
		return "job_limits_unverified"
	case c.ImmediateJobMemoryLimit > 0 && (c.ImmediateJobPeakMemory > c.ImmediateJobMemoryLimit || c.ImmediateJobMemoryLimit-c.ImmediateJobPeakMemory < n.Commit):
		return "job_memory_headroom"
	case c.ImmediateProcessMemoryLimit > 0 && c.ImmediateProcessMemoryLimit < winCommitPerProfile:
		return "process_memory_limit"
	case c.ImmediateJobProcessLimit > 0 && (c.ImmediateJobActiveProcesses > c.ImmediateJobProcessLimit || c.ImmediateJobProcessLimit-c.ImmediateJobActiveProcesses < n.ProcessReserve):
		return "job_process_headroom"
	case c.InJob:
		// QueryInformationJobObject(NULL) observes the immediate associated
		// job, not every ancestor of a potentially nested host job. Windows
		// process/thread counts are usage, not a fixed global capacity.
		return "job_ancestry_unverified"
	default:
		return "observed_resource_estimate_only"
	}
}
func multiplyWinPages(pages, pageSize uintptr) (uint64, error) {
	if pageSize == 0 || uint64(pages) > math.MaxUint64/uint64(pageSize) {
		return 0, errWinCapacity
	}
	return uint64(pages) * uint64(pageSize), nil
}
func winCapacityAt(work string) (c winCapacityObservation, err error) {
	mem := winMemoryStatus{Length: uint32(unsafe.Sizeof(winMemoryStatus{}))}
	ret, _, _ := winGlobalMemory.Call(uintptr(unsafe.Pointer(&mem)))
	if ret == 0 || mem.TotalPhys == 0 || mem.AvailPhys > mem.TotalPhys || mem.AvailPageFile > mem.TotalPageFile {
		return c, errWinCapacity
	}
	perf := winPerformanceInfo{Size: uint32(unsafe.Sizeof(winPerformanceInfo{}))}
	ret, _, _ = winPerformance.Call(uintptr(unsafe.Pointer(&perf)), uintptr(unsafe.Sizeof(perf)))
	if ret == 0 || perf.ProcessCount == 0 || perf.ThreadCount < perf.ProcessCount || perf.HandleCount == 0 {
		return c, errWinCapacity
	}
	c.PhysicalTotal = mem.TotalPhys
	physAvail, e := multiplyWinPages(perf.PhysicalAvailable, perf.PageSize)
	if e != nil {
		return c, e
	}
	c.PhysicalAvailable = min(mem.AvailPhys, physAvail)
	c.CommitTotal, e = multiplyWinPages(perf.CommitTotal, perf.PageSize)
	if e != nil {
		return c, e
	}
	c.CommitLimit, e = multiplyWinPages(perf.CommitLimit, perf.PageSize)
	if e != nil || c.CommitLimit < c.CommitTotal {
		return c, errWinCapacity
	}
	c.ProcessCommitAvailable = mem.AvailPageFile
	c.CommitHeadroom = min(c.CommitLimit-c.CommitTotal, c.ProcessCommitAvailable)
	c.SystemProcesses = perf.ProcessCount
	c.SystemThreads = perf.ThreadCount
	c.SystemHandles = perf.HandleCount
	p, e := windows.UTF16PtrFromString(work)
	if e != nil {
		return c, e
	}
	if e = windows.GetDiskFreeSpaceEx(p, &c.DiskAvailable, nil, nil); e != nil {
		return c, e
	}
	var processMask, systemMask uintptr
	ret, _, _ = winAffinity.Call(uintptr(windows.CurrentProcess()), uintptr(unsafe.Pointer(&processMask)), uintptr(unsafe.Pointer(&systemMask)))
	if ret == 0 || processMask == 0 || systemMask == 0 || processMask&^systemMask != 0 {
		return c, errWinCapacity
	}
	c.AffinityCPUs = bits.OnesCount64(uint64(processMask))
	c.GoUsableCPUs = min(runtime.NumCPU(), runtime.GOMAXPROCS(0))
	c.CPUMilliCores = uint64(min(c.AffinityCPUs, c.GoUsableCPUs)) * 1000
	if c.CPUMilliCores == 0 {
		return c, errWinCapacity
	}
	var inJob int32
	ret, _, _ = winInJob.Call(uintptr(windows.CurrentProcess()), 0, uintptr(unsafe.Pointer(&inJob)))
	if ret == 0 || (inJob != 0 && inJob != 1) {
		return c, errWinCapacity
	}
	c.InJob = inJob != 0
	if c.InJob {
		var extended windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
		var acct winJobAccounting
		var cpu winJobCPU
		if windows.QueryInformationJobObject(0, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&extended)), uint32(unsafe.Sizeof(extended)), nil) != nil ||
			windows.QueryInformationJobObject(0, windows.JobObjectBasicAccountingInformation, uintptr(unsafe.Pointer(&acct)), uint32(unsafe.Sizeof(acct)), nil) != nil {
			// Nonprivileged query may be denied. Preserve the host values but
			// do not treat the job limit as unlimited or authorize launches.
			return c, nil
		}
		c.ImmediateJobObserved = true
		flags := extended.BasicLimitInformation.LimitFlags
		c.ImmediateJobLimitFlags = flags
		c.ImmediateJobActiveProcesses = acct.ActiveProcesses
		if flags&windows.JOB_OBJECT_LIMIT_ACTIVE_PROCESS != 0 {
			c.ImmediateJobProcessLimit = extended.BasicLimitInformation.ActiveProcessLimit
		}
		if flags&windows.JOB_OBJECT_LIMIT_JOB_MEMORY != 0 {
			c.ImmediateJobMemoryLimit = uint64(extended.JobMemoryLimit)
		}
		c.ImmediateJobPeakMemory = uint64(extended.PeakJobMemoryUsed)
		if flags&windows.JOB_OBJECT_LIMIT_PROCESS_MEMORY != 0 {
			c.ImmediateProcessMemoryLimit = uint64(extended.ProcessMemoryLimit)
		}
		if windows.QueryInformationJobObject(0, windows.JobObjectCpuRateControlInformation, uintptr(unsafe.Pointer(&cpu)), uint32(unsafe.Sizeof(cpu)), nil) == nil {
			c.ImmediateJobCPURateFlags = cpu.Flags
			c.ImmediateJobCPURateValue = cpu.Rate
			if cpu.Flags&1 != 0 && cpu.Flags&4 != 0 && cpu.Rate > 0 && cpu.Rate <= 10000 {
				c.CPUMilliCores = min(c.CPUMilliCores, uint64(c.AffinityCPUs)*1000*uint64(cpu.Rate)/10000)
			} else if cpu.Flags&1 != 0 && cpu.Flags&16 != 0 {
				maxRate := cpu.Rate >> 16
				if maxRate > 0 && maxRate <= 10000 {
					c.CPUMilliCores = min(c.CPUMilliCores, uint64(c.AffinityCPUs)*1000*uint64(maxRate)/10000)
				}
			}
		}
	}
	return c, nil
}

type winLeaderSample struct {
	Creation100ns  uint64 `json:"-"`
	WorkingSet     uint64 `json:"workingSet"`
	PeakWorkingSet uint64 `json:"peakWorkingSet"`
	PrivateBytes   uint64 `json:"privateBytes"`
	CPUTotal100ns  uint64 `json:"cpuTotal100ns"`
}
type winOwnedLeader struct {
	handle   windows.Handle
	creation uint64
}

func winTime64(t windows.Filetime) uint64 { return uint64(t.HighDateTime)<<32 | uint64(t.LowDateTime) }

// pid and expectedExe must come from an owned process receipt, not arbitrary
// user-supplied selectors. Keeping the handle prevents PID reuse ambiguity.
func openWinOwnedLeader(pid uint32, expectedExe string) (*winOwnedLeader, error) {
	if pid == 0 || !filepath.IsAbs(expectedExe) {
		return nil, errWinCapacity
	}
	want, e := filepath.EvalSymlinks(expectedExe)
	if e != nil {
		return nil, e
	}
	handle, e := windows.OpenProcess(windows.PROCESS_QUERY_INFORMATION|windows.PROCESS_VM_READ|windows.SYNCHRONIZE, false, pid)
	if e != nil {
		return nil, e
	}
	fail := func(e error) (*winOwnedLeader, error) { return nil, errors.Join(e, windows.CloseHandle(handle)) }
	buf := make([]uint16, 32768)
	n := uint32(len(buf))
	if e = windows.QueryFullProcessImageName(handle, 0, &buf[0], &n); e != nil || n == 0 || int(n) >= len(buf) {
		return fail(errWinCapacity)
	}
	got, e := filepath.EvalSymlinks(windows.UTF16ToString(buf[:n]))
	if e != nil || !strings.EqualFold(filepath.Clean(got), filepath.Clean(want)) {
		return fail(errWinCapacity)
	}
	var created, exited, kernel, user windows.Filetime
	if e = windows.GetProcessTimes(handle, &created, &exited, &kernel, &user); e != nil || winTime64(created) == 0 {
		return fail(errWinCapacity)
	}
	l := &winOwnedLeader{handle: handle, creation: winTime64(created)}
	if _, e = l.sample(); e != nil {
		return fail(e)
	}
	return l, nil
}
func (l *winOwnedLeader) close() error { return windows.CloseHandle(l.handle) }
func (l *winOwnedLeader) sample() (s winLeaderSample, err error) {
	if l == nil || l.handle == 0 {
		return s, errWinCapacity
	}
	wait, e := windows.WaitForSingleObject(l.handle, 0)
	if e != nil || wait != uint32(windows.WAIT_TIMEOUT) {
		return s, errWinCapacity
	}
	var created, exited, kernel, user windows.Filetime
	if e = windows.GetProcessTimes(l.handle, &created, &exited, &kernel, &user); e != nil {
		return s, e
	}
	s.Creation100ns = winTime64(created)
	kt, ut := winTime64(kernel), winTime64(user)
	if s.Creation100ns != l.creation || kt > math.MaxUint64-ut {
		return s, errWinCapacity
	}
	s.CPUTotal100ns = kt + ut
	m := winProcessMemoryInfo{Size: uint32(unsafe.Sizeof(winProcessMemoryInfo{}))}
	ret, _, _ := winProcessMemory.Call(uintptr(l.handle), uintptr(unsafe.Pointer(&m)), uintptr(unsafe.Sizeof(m)))
	if ret == 0 || m.WorkingSet == 0 || m.PrivateUsage == 0 || m.PeakWorkingSet < m.WorkingSet {
		return s, errWinCapacity
	}
	s.WorkingSet = uint64(m.WorkingSet)
	s.PeakWorkingSet = uint64(m.PeakWorkingSet)
	s.PrivateBytes = uint64(m.PrivateUsage)
	wait, e = windows.WaitForSingleObject(l.handle, 0)
	if e != nil || wait != uint32(windows.WAIT_TIMEOUT) {
		return s, errWinCapacity
	}
	return s, nil
}

type winCapacityReport struct {
	Schema                      string                 `json:"schema"`
	Status                      string                 `json:"status"`
	Platform                    string                 `json:"platform"`
	Host                        winCapacityObservation `json:"host"`
	ActiveNonLoopbackInterfaces int                    `json:"activeNonLoopbackInterfaces"`
	Sample1                     winLeaderSample        `json:"sample1"`
	Sample2                     winLeaderSample        `json:"sample2"`
	SelfBirthUnchanged          bool                   `json:"selfBirthUnchanged"`
	SelfSampleIntervalMS        int64                  `json:"selfSampleIntervalMs"`
	Tiers                       []winCapacityTier      `json:"tiers"`
	BrowserExecuted             bool                   `json:"browserExecuted"`
	IsolationVerified           bool                   `json:"isolationVerified"`
}

func TestWindowsNativeResourceObservation(t *testing.T) {
	if os.Getenv("OPENBROWSER_WINDOWS_CAPACITY_ONLY") != "1" {
		t.Skip("opt-in native Windows capacity and self-process observation only")
	}
	r := winCapacityReport{Schema: "ob-windows-capacity-only-v1", Status: "incomplete", Platform: "windows/amd64", Tiers: []winCapacityTier{}}
	t.Cleanup(func() {
		if !t.Failed() && len(r.Tiers) == 3 && r.SelfBirthUnchanged {
			r.Status = "observed"
		}
		b, _ := json.Marshal(r)
		t.Logf("windows-native-capacity-report %s", b)
	})
	root := t.TempDir()
	h, e := winCapacityAt(root)
	if e != nil {
		t.Fatal("native capacity sensor failed")
	}
	r.Host = h
	ifaces, e := net.Interfaces()
	if e != nil {
		t.Fatal("read-only interface observation failed")
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp != 0 && iface.Flags&net.FlagLoopback == 0 {
			r.ActiveNonLoopbackInterfaces++
		}
	}
	exe, e := os.Executable()
	if e != nil {
		t.Fatal("self executable unavailable")
	}
	leader, e := openWinOwnedLeader(uint32(os.Getpid()), exe)
	if e != nil {
		t.Fatal("self process handle observation failed")
	}
	defer func() {
		if e := leader.close(); e != nil {
			t.Error("self process access handle was not released")
		}
	}()
	r.Sample1, e = leader.sample()
	if e != nil {
		t.Fatal("initial own process sample failed")
	}
	start := time.Now()
	time.Sleep(250 * time.Millisecond)
	r.Sample2, e = leader.sample()
	if e != nil {
		t.Fatal("second own process sample failed")
	}
	r.SelfSampleIntervalMS = time.Since(start).Milliseconds()
	r.SelfBirthUnchanged = r.Sample1.Creation100ns == r.Sample2.Creation100ns && r.Sample1.Creation100ns != 0 && r.Sample2.CPUTotal100ns >= r.Sample1.CPUTotal100ns
	if !r.SelfBirthUnchanged || r.SelfSampleIntervalMS < 250 {
		t.Fatal("own-process observation inconsistent")
	}
	for _, tier := range []int{5, 10, 20} {
		need, e := winCapacityNeedFor(tier)
		if e != nil {
			t.Fatal(e)
		}
		r.Tiers = append(r.Tiers, winCapacityTier{RequestedProfiles: tier, Required: need, ResourceAssessment: winResourceAssessment(h, need)})
	}
}
func TestWindowsNativeCapacityPolicy(t *testing.T) {
	n, e := winCapacityNeedFor(5)
	if e != nil {
		t.Fatal(e)
	}
	c := winCapacityObservation{PhysicalAvailable: n.Physical, CommitHeadroom: n.Commit, DiskAvailable: n.Disk, CPUMilliCores: n.CPUMilliCores}
	if got := winResourceAssessment(c, n); got != "observed_resource_estimate_only" {
		t.Fatal(got)
	}
	for _, tier := range []int{10, 20} {
		need, e := winCapacityNeedFor(tier)
		if e != nil || winResourceAssessment(c, need) != "physical_memory_headroom" {
			t.Fatal(tier, e)
		}
	}
	if _, e = winCapacityNeedFor(2); e == nil {
		t.Fatal("unsupported tier accepted")
	}
	c.InJob = true
	if got := winResourceAssessment(c, n); got != "job_limits_unverified" {
		t.Fatal(got)
	}
	c.ImmediateJobObserved = true
	c.ImmediateJobProcessLimit = 10
	c.ImmediateJobActiveProcesses = 5
	if got := winResourceAssessment(c, n); got != "job_process_headroom" {
		t.Fatal(got)
	}
	c.ImmediateJobProcessLimit = 0
	if got := winResourceAssessment(c, n); got != "job_ancestry_unverified" {
		t.Fatal(got)
	}
	if _, e = multiplyWinPages(^uintptr(0), 4096); e == nil {
		t.Fatal("overflow accepted")
	}
}
