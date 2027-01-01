package browserconfig

import (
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
