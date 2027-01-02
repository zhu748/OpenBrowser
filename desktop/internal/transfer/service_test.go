package transfer

import (
	"errors"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
)

func TestTransferPackageRoundTripEncryptionAndIntegrity(t *testing.T) {
	store, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	payload := Payload{
		ProfileName:  "Work Profile",
		Family:       "chromium",
		Version:      "158.0",
		KernelDigest: "abc123",
		Remark:       "demo remark",
		Tags:         []string{"alpha"},
		Cookies:      []processes.Cookie{{Name: "k", Value: "v", Domain: "127.0.0.1", Path: "/"}},
	}

	// Plaintext round-trip.
	jPlain, err := store.WriteExport("p1", payload, "")
	if err != nil || jPlain.Status != "completed" || jPlain.Encrypted {
		t.Fatalf("plaintext export failed: %+v %v", jPlain, err)
	}
	rawPlain, _, err := store.ReadPackageFile(jPlain.FileName)
	if err != nil {
		t.Fatal(err)
	}
	decPlain, envPlain, err := DecodePackage(rawPlain, "")
	if err != nil || decPlain.ProfileName != "Work Profile" || envPlain.SHA256 != jPlain.SHA256 {
		t.Fatalf("plaintext decode failed: %+v %v", decPlain, err)
	}

	// Encrypted AES-256-GCM + scrypt round-trip.
	jEnc, err := store.WriteExport("p1", payload, "strong-passphrase")
	if err != nil || !jEnc.Encrypted {
		t.Fatalf("encrypted export failed: %+v %v", jEnc, err)
	}
	rawEnc, _, err := store.ReadPackageFile(jEnc.FileName)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := DecodePackage(rawEnc, ""); !errors.Is(err, ErrPassphrase) {
		t.Fatalf("expected ErrPassphrase for empty pass, got %v", err)
	}
	if _, _, err := DecodePackage(rawEnc, "wrong"); !errors.Is(err, ErrPassphrase) {
		t.Fatalf("expected ErrPassphrase for wrong pass, got %v", err)
	}
	decEnc, _, err := DecodePackage(rawEnc, "strong-passphrase")
	if err != nil || decEnc.Remark != "demo remark" || len(decEnc.Cookies) != 1 {
		t.Fatalf("encrypted decode failed: %+v %v", decEnc, err)
	}

	// Tampered SHA-256 rejection.
	tampered := strings.Replace(string(rawPlain), jPlain.SHA256, strings.Repeat("0", 64), 1)
	if _, _, err := DecodePackage([]byte(tampered), ""); !errors.Is(err, ErrIntegrity) {
		t.Fatalf("expected ErrIntegrity, got %v", err)
	}

	// Traversal rejection.
	if _, _, err := store.ReadPackageFile("../secret.obpkg"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for traversal, got %v", err)
	}

	jobs, err := store.ListJobs()
	if err != nil || len(jobs) != 2 {
		t.Fatalf("expected 2 jobs, got %d (%v)", len(jobs), err)
	}
	pkgs, err := store.ListPackages()
	if err != nil || len(pkgs) != 2 {
		t.Fatalf("expected 2 packages, got %d (%v)", len(pkgs), err)
	}
}
