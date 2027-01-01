package browserconfig

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

type historicTarget struct {
	Kernel        kernels.KernelID `json:"kernel"`
	Tag           string           `json:"tag"`
	OS            string           `json:"os"`
	Arch          string           `json:"arch"`
	ArchiveSHA256 string           `json:"archiveSha256"`
	TreeSHA256    string           `json:"treeSha256"`
}

func (p historicTarget) target() Target {
	return Target{Kernel: p.Kernel, Tag: p.Tag, Platform: kernels.Platform{OS: p.OS, Arch: p.Arch}, ArchiveSHA256: p.ArchiveSHA256, TreeSHA256: p.TreeSHA256}
}

type historicPhase struct {
	Name   string `json:"name"`
	Passed bool   `json:"passed"`
}
type historicIdentity struct {
	Target historicTarget `json:"target"`
	Commit string         `json:"commit"`
	Binary string         `json:"testBinarySha256"`
}
type historicNativeReceipt struct {
	Schema  string         `json:"schema"`
	Status  string         `json:"status"`
	Target  historicTarget `json:"target"`
	Commit  string         `json:"previewRequestedCommit"`
	Binary  string         `json:"testBinarySha256"`
	Prepare struct {
		Status   string           `json:"status"`
		Identity historicIdentity `json:"identity"`
		Phases   []historicPhase  `json:"phases"`
	} `json:"prepare"`
	Runtime struct {
		Status   string           `json:"status"`
		Identity historicIdentity `json:"identity"`
		Phases   []historicPhase  `json:"phases"`
		Max      int              `json:"profilesMaximum"`
		Isolated bool             `json:"runtimeNetworkIsolated"`
	} `json:"runtime"`
}

// The registry is compiled into the app; it does not read mutable remote or
// local reports at runtime. This independent regression pins the exact
// committed receipt supporting its historical lifecycle evidence category.
func TestSharedGenerationReceiptSupportsBoundedDirectoryObservation(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "docs", "refactor-wails", "evidence", "shared-generation-linux-130.json"))
	if err != nil {
		t.Fatal(err)
	}
	var r historicNativeReceipt
	if err = json.Unmarshal(data, &r); err != nil {
		t.Fatal(err)
	}
	if r.Schema != "ob-shared-generation-ci-v1" || r.Status != "succeeded" || r.Target.target() != camoucatLinux || r.Prepare.Status != "verified" || r.Runtime.Status != "succeeded" || r.Runtime.Max != 2 || !r.Runtime.Isolated {
		t.Fatal("receipt no longer supports exact historical observation")
	}
	const commit = "8106b06239500c699366bc988cbd4f10a3ad428c"
	if r.Commit != commit || !digestPattern.MatchString(r.Binary) {
		t.Fatal("receipt build identity changed")
	}
	for _, identity := range []historicIdentity{r.Prepare.Identity, r.Runtime.Identity} {
		if identity.Commit != commit || identity.Binary != r.Binary || identity.Target.target() != camoucatLinux {
			t.Fatal("preparation and runtime identity differ")
		}
	}
	check := func(phases []historicPhase, count int, required ...string) {
		t.Helper()
		if len(phases) != count {
			t.Fatal("wrong phase count", len(phases))
		}
		seen := map[string]bool{}
		for _, phase := range phases {
			if !phase.Passed || seen[phase.Name] {
				t.Fatal("failed or duplicate phase", phase.Name)
			}
			seen[phase.Name] = true
		}
		for _, name := range required {
			if !seen[name] {
				t.Fatal("missing required proof", name)
			}
		}
	}
	check(r.Prepare.Phases, 5, "exact_official_release_selected", "verified_immutable_install", "exact_tree_reverified")
	check(r.Runtime.Phases, 25, "isolation_preflight", "initial_distinct_owned_processes", "initial_browser_directory_entries", "b_unaffected_by_a_stop", "restart_a_same_pin_and_directory", "restart_distinct_owned_processes", "restart_browser_directory_entries", "a_unaffected_by_b_stop", "kernel_tree_and_profile_pins_unchanged", "owned_shutdown", "isolation_postflight")
	observed := Lookup(camoucatLinux)
	if observed.ManagedProfileDirectory.Evidence != NativeProfileLifecycle || observed.ManagedProfileDirectory.Supported || observed.UILanguage.Supported || observed.UITheme.Supported {
		t.Fatal("historical observation became unsupported runtime permission")
	}
}

// Pin the exact committed negative native receipt. The static registry
// neither reads mutable runtime reports nor infers a result for another host.
func TestJammyRestartIntegrityReceiptSupportsOnlyHistoricalWarning(t *testing.T) {
	raw, e := os.ReadFile(filepath.Join("..", "..", "..", "docs", "refactor-wails", "evidence", "chromium-jammy-runtime-fa460d3f.json"))
	if e != nil {
		t.Fatal(e)
	}
	sha := sha256.Sum256(raw)
	if hex.EncodeToString(sha[:]) != "915d46517603f32434c7b830ecbfb0859465972eba7dc5932c2fae907cc60105" {
		t.Fatal("historical runtime receipt bytes changed")
	}
	var r struct {
		Schema          string           `json:"schema"`
		Status          string           `json:"status"`
		Identity        historicIdentity `json:"identity"`
		Phases          []historicPhase  `json:"phases"`
		CyclesStarted   int              `json:"cyclesStarted"`
		CyclesCompleted int              `json:"cyclesCompleted"`
		FailurePhase    string           `json:"failurePhase"`
		FailureCode     string           `json:"failureCode"`
		FailureCleanup  struct {
			SupervisorShutdownReturnedNil bool `json:"supervisorShutdownReturnedNil"`
			StoppedLeaseConfirmed         bool `json:"stoppedLeaseConfirmed"`
			IsolationPostflightConfirmed  bool `json:"isolationPostflightConfirmed"`
		} `json:"failureCleanup"`
		PayloadDifference struct {
			Status                      string `json:"status"`
			BaselineDigest              string `json:"baselineDigest"`
			RootIdentityConfirmed       bool   `json:"rootIdentityConfirmed"`
			BeforeEntries               int    `json:"beforeEntries"`
			AfterEntries                int    `json:"afterEntries"`
			Added                       int    `json:"added"`
			Removed                     int    `json:"removed"`
			KindChanged                 int    `json:"kindChanged"`
			ExistingRegularBytesChanged int    `json:"existingRegularBytesChanged"`
			AddedRegularContentsNotRead int    `json:"addedRegularContentsNotRead"`
			DetailsTruncated            bool   `json:"detailsTruncated"`
			Details                     []struct {
				InExecutableDirectory bool     `json:"inExecutableDirectory"`
				AfterKind             string   `json:"afterKind"`
				Changes               []string `json:"changes"`
			} `json:"details"`
		} `json:"payloadDifference"`
	}
	if e = json.Unmarshal(raw, &r); e != nil {
		t.Fatal(e)
	}
	if r.Schema != "ob-chromium-jammy-runtime-v4" || r.Status != "incomplete" || r.Identity.Commit != "fa460d3f861b8c9711ca6cbe74ca1cd1031b22bb" || r.Identity.Binary != "75aa9cdddaef3ecbcd0352976d4252bd55c24091e1413c41f28e27cf49ab61df" || r.Identity.Target.target() != chromiumLinux || r.CyclesStarted != 1 || r.CyclesCompleted != 1 || r.FailurePhase != "cycle_2_executable_verification" || r.FailureCode != "kernel_integrity_rejected" {
		t.Fatal("receipt does not support exact negative observation")
	}
	if len(r.Phases) != 21 {
		t.Fatal("phase count changed")
	}
	seen := map[string]bool{}
	for _, phase := range r.Phases {
		if _, exists := seen[phase.Name]; exists {
			t.Fatal("duplicate phase")
		}
		seen[phase.Name] = phase.Passed
		if phase.Passed != (phase.Name != r.FailurePhase) {
			t.Fatal("unexpected phase result", phase.Name)
		}
	}
	for _, required := range []string{"exact_prepared_generation", "readonly_payload_baseline", "cycle_1_start", "cycle_1_observed_owned_live", "cycle_1_confirm_owned_stop", "cycle_2_profile_identity"} {
		if !seen[required] {
			t.Fatal("missing required native boundary", required)
		}
	}
	if _, started := seen["cycle_2_start"]; started || !r.FailureCleanup.SupervisorShutdownReturnedNil || !r.FailureCleanup.StoppedLeaseConfirmed || !r.FailureCleanup.IsolationPostflightConfirmed {
		t.Fatal("unexpected second start or unconfirmed failure cleanup")
	}
	d := r.PayloadDifference
	if d.Status != "observed" || d.BaselineDigest != chromiumLinux.TreeSHA256 || !d.RootIdentityConfirmed || d.BeforeEntries != 675 || d.AfterEntries != 676 || d.Added != 1 || d.Removed != 0 || d.KindChanged != 0 || d.ExistingRegularBytesChanged != 0 || d.AddedRegularContentsNotRead != 0 || d.DetailsTruncated || len(d.Details) != 2 {
		t.Fatal("receipt does not show a single additional empty directory")
	}
	added := 0
	for _, detail := range d.Details {
		if len(detail.Changes) == 1 && detail.Changes[0] == "added" && detail.InExecutableDirectory && detail.AfterKind == "dir" {
			added++
		}
	}
	if added != 1 {
		t.Fatal("actual added directory proof absent")
	}
	out := Lookup(chromiumLinux)
	if out.ManagedProfileDirectory.Evidence != NativeRestartIntegrityRejected || out.ManagedProfileDirectory.Supported || out.UILanguage.Supported || out.UITheme.Supported || out.UILanguage.Evidence == NativeRestartIntegrityRejected || out.UITheme.Evidence == NativeRestartIntegrityRejected {
		t.Fatal("historic rejection promoted to support or displaced scope")
	}
}
