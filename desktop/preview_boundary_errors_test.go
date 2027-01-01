package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/accounts"
	"github.com/zhu748/OpenBrowser/desktop/internal/extensions"
	"github.com/zhu748/OpenBrowser/desktop/internal/legacymigration"
	"github.com/zhu748/OpenBrowser/desktop/internal/templates"
)

const privateErrorFixture = "synthetic-private-path-or-payload-never-return"

func TestPreviewBoundaryErrorReturnsOnlyStaticSentinels(t *testing.T) {
	noisy := &os.PathError{Op: "open", Path: privateErrorFixture, Err: os.ErrNotExist}
	for _, tt := range []struct {
		name            string
		sanitize        func(error) error
		known, fallback error
	}{
		{"extension", extensionBoundaryError, extensions.ErrInvalidManifest, errPreviewExtensionUnavailable},
		{"migration", migrationBoundaryError, legacymigration.ErrSourceChanged, errPreviewMigrationUnavailable},
		{"account", accountBoundaryError, accounts.ErrCorrupt, accounts.ErrIO},
		{"template", templateBoundaryError, templates.ErrInvalid, templates.ErrIO},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if tt.sanitize(nil) != nil {
				t.Fatal("nil failure synthesized")
			}
			if got := tt.sanitize(noisy); got != tt.fallback {
				t.Fatal("raw error escaped", got)
			}
			if got := tt.sanitize(errors.Join(fmt.Errorf("%w: %s", tt.known, privateErrorFixture), noisy)); got != tt.known {
				t.Fatal("semantic sentinel not projected", got)
			}
			for _, sentinel := range []error{context.Canceled, context.DeadlineExceeded} {
				if got := tt.sanitize(fmt.Errorf("%w: %s", sentinel, privateErrorFixture)); got != sentinel {
					t.Fatal("context outcome lost", got)
				}
			}
		})
	}
}

func TestPreviewNativePickerErrorsDoNotCrossBridge(t *testing.T) {
	root := t.TempDir()
	s, err := extensions.New(filepath.Join(root, "inventory"))
	if err != nil {
		t.Fatal(err)
	}
	a := NewApp(catalogFixture{})
	a.extensions.store = s
	defer a.shutdown(context.Background())
	missing := filepath.Join(root, privateErrorFixture)
	a.setExtensionPicker(func(string) (string, error) { return missing, nil })
	if _, err = a.SelectPreviewExtension("directory"); err != errPreviewExtensionUnavailable {
		t.Fatal("source path escaped on actual stat failure", err)
	}
	a.setExtensionPicker(func(string) (string, error) {
		return "", fmt.Errorf("%w: %s", extensions.ErrInvalidManifest, privateErrorFixture)
	})
	if _, err = a.SelectPreviewExtension("directory"); err != extensions.ErrInvalidManifest {
		t.Fatal("picker didn't sanitize wrapped known error", err)
	}
	a.setMigrationPicker(func() (string, error) { return "", errors.New(privateErrorFixture) })
	if _, err = a.SelectPreviewMigrationPlan(true); err != errPreviewMigrationUnavailable {
		t.Fatal("raw migration picker error escaped", err)
	}
	a.setMigrationPicker(func() (string, error) {
		return "", fmt.Errorf("%w: %s", legacymigration.ErrSnapshotRequired, privateErrorFixture)
	})
	if _, err = a.SelectPreviewMigrationPlan(true); err != legacymigration.ErrSnapshotRequired {
		t.Fatal("wrapped migration error escaped", err)
	}
	calls := 0
	a.setExtensionPicker(func(string) (string, error) { calls++; return "", nil })
	a.setMigrationPicker(func() (string, error) { calls++; return "", nil })
	a.cancel()
	if _, err = a.SelectPreviewExtension("file"); err != context.Canceled {
		t.Fatal(err)
	}
	if _, err = a.SelectPreviewMigrationPlan(true); err != context.Canceled {
		t.Fatal(err)
	}
	if calls != 0 {
		t.Fatal("native picker invoked after app cancellation")
	}
}

func TestPreviewDataRootFailuresRedacted(t *testing.T) {
	// Redirect only this test's config root to a synthetic non-directory.
	// Never read or change the user's actual configuration directory.
	bad := filepath.Join(t.TempDir(), privateErrorFixture)
	if e := os.WriteFile(bad, nil, 0600); e != nil {
		t.Fatal(e)
	}
	switch runtime.GOOS {
	case "linux":
		t.Setenv("XDG_CONFIG_HOME", bad)
	case "windows":
		t.Setenv("APPDATA", bad)
	case "darwin":
		t.Setenv("HOME", bad)
	default:
		t.Skip("config-root environment not reviewed for this platform")
	}
	a := NewApp(catalogFixture{})
	defer a.shutdown(context.Background())
	if _, err := a.ListPreviewAccounts(); err != accounts.ErrIO {
		t.Fatal("account root failure escaped", err)
	}
	if _, err := a.ListPreviewTemplates(); err != templates.ErrIO {
		t.Fatal("template root failure escaped", err)
	}
	if _, err := a.ListPreviewExtensions(); err != errPreviewExtensionUnavailable {
		t.Fatal("extension root failure escaped", err)
	}
}

func TestPreviewMutationWrappedReceiptsRemainAuthoritative(t *testing.T) {
	acct := accounts.Account{ID: "synthetic"}
	r, e := accountResult(acct, fmt.Errorf("%w: %s", accounts.ErrDurabilityUncertain, privateErrorFixture))
	if e != nil || r.Account != acct || !r.DurabilityUncertain || r.Conflict {
		t.Fatal(r, e)
	}
	tpl := templates.Record{ID: "synthetic"}
	v, e := templateResult(tpl, fmt.Errorf("%w: %s", templates.ErrStale, privateErrorFixture))
	if e != nil || v.Template.ID != tpl.ID || !v.Conflict || v.DurabilityUncertain {
		t.Fatal(v, e)
	}
	v, e = templateResult(tpl, fmt.Errorf("%w: %s", templates.ErrDurability, privateErrorFixture))
	if e != nil || v.Template.ID != tpl.ID || v.Conflict || !v.DurabilityUncertain {
		t.Fatal(v, e)
	}
}
