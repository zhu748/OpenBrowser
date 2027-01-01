package profileversions

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profilebackup"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

var oldRef = kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: strings.Repeat("a", 64)}
var newRef = kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: strings.Repeat("b", 64)}
var newBeta = kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: strings.Repeat("c", 64)}
var unknownRef = kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: strings.Repeat("d", 64)}
var olderRef = kernels.InstallRef{Kernel: kernels.FingerprintChromium, SHA256: strings.Repeat("e", 64)}

const oldTag = "142.0.7444.175"
const newTag = "144.0.7559.132"

type fakeVerifier map[kernels.InstallRef]kernels.Installed

func (v fakeVerifier) Verify(ctx context.Context, ref kernels.InstallRef) (kernels.Installed, error) {
	if e := ctx.Err(); e != nil {
		return kernels.Installed{}, e
	}
	m, ok := v[ref]
	if !ok {
		return m, errors.New("not installed")
	}
	return m, nil
}
func fixtureVerifier() fakeVerifier {
	return fakeVerifier{
		oldRef:     {Ref: oldRef, Tag: oldTag, Integrity: "verified", PrereleaseKnown: true},
		newRef:     {Ref: newRef, Tag: newTag, Integrity: "verified", PrereleaseKnown: true},
		newBeta:    {Ref: newBeta, Tag: "150.0.7871.186", Integrity: "verified", PrereleaseKnown: true, Prerelease: true},
		unknownRef: {Ref: unknownRef, Tag: "158.0.8127.107", Integrity: "verified"},
		olderRef:   {Ref: olderRef, Tag: "139.0.7258.154", Integrity: "verified", PrereleaseKnown: true},
	}
}

type fixture struct {
	db           *profiledb.Store
	backup       *profilebackup.Store
	service      *Service
	profile      profiledb.Profile
	root, source string
}

func createFixture(t *testing.T) fixture {
	t.Helper()
	root := filepath.Join(t.TempDir(), "preview")
	db, e := profiledb.Open(root)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = db.Close() })
	p, e := db.CreateProfile(profiledb.ProfileDraft{Name: "Synthetic", Family: profiledb.Chromium, Version: oldTag, KernelDigest: oldRef.SHA256})
	if e != nil {
		t.Fatal(e)
	}
	src, e := db.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	put(t, src, "sample", "older data")
	b, e := profilebackup.New(db)
	if e != nil {
		t.Fatal(e)
	}
	s, e := New(db, b, fixtureVerifier())
	if e != nil {
		t.Fatal(e)
	}
	return fixture{db, b, s, p, root, src}
}
func put(t *testing.T, dir, name, value string) {
	t.Helper()
	if e := os.WriteFile(filepath.Join(dir, name), []byte(value), 0600); e != nil {
		t.Fatal(e)
	}
}
func assertData(t *testing.T, dir, want string) {
	t.Helper()
	data, e := os.ReadFile(filepath.Join(dir, "sample"))
	if e != nil || string(data) != want {
		t.Fatal(string(data), e)
	}
}
func TestExplicitUpdateAndRollbackPreserveAllData(t *testing.T) {
	ctx := context.Background()
	f := createFixture(t)
	receipt, e := f.service.Update(ctx, f.profile.ID, f.profile.Revision, newRef, false)
	if e != nil {
		t.Fatal(e)
	}
	if receipt.State != "published" || receipt.Before != f.profile || receipt.After.KernelDigest != newRef.SHA256 || receipt.After.DataDirID == f.profile.DataDirID || receipt.Backup.KernelDigest != oldRef.SHA256 || receipt.Backup.Revision != f.profile.Revision {
		t.Fatal(receipt)
	}
	current := receipt.After
	newDir, e := f.db.PrepareDataDir(current.ID, current.Revision)
	if e != nil {
		t.Fatal(e)
	}
	assertData(t, newDir, "older data")
	assertData(t, f.source, "older data")
	put(t, newDir, "sample", "newer schema")
	if _, e = f.service.Update(ctx, current.ID, current.Revision, oldRef, false); !errors.Is(e, ErrDirection) {
		t.Fatal("direct downgrade allowed", e)
	}
	stage, e := f.service.StageRollback(ctx, current.ID, current.Revision, receipt.Backup.ID, oldRef, false)
	if e != nil {
		t.Fatal(e)
	}
	if stage.Backup != receipt.Backup || stage.TargetRevision != current.Revision {
		t.Fatal(stage)
	}
	unchanged, e := f.db.GetProfile(current.ID)
	if e != nil || unchanged != current {
		t.Fatal("stage activated a version", unchanged, e)
	}
	assertData(t, newDir, "newer schema")
	put(t, newDir, "sample", "newer schema + later changes")
	if _, e = f.service.ApplyRollback(ctx, current.ID, current.Revision, receipt.Backup.ID, stage.ID, newRef, false); e == nil {
		t.Fatal("mistyped target accepted")
	}
	rolled, e := f.service.ApplyRollback(ctx, current.ID, current.Revision, receipt.Backup.ID, stage.ID, oldRef, false)
	if e != nil {
		t.Fatal(e)
	}
	if rolled.State != "published" || rolled.After.KernelDigest != oldRef.SHA256 || rolled.After.Version != oldTag || rolled.After.DataDirID == current.DataDirID || rolled.After.DataDirID == f.profile.DataDirID || rolled.Backup.KernelDigest != newRef.SHA256 || rolled.Stage == nil || *rolled.Stage != stage {
		t.Fatal(rolled)
	}
	restored, e := f.db.PrepareDataDir(rolled.After.ID, rolled.After.Revision)
	if e != nil {
		t.Fatal(e)
	}
	assertData(t, restored, "older data")
	assertData(t, f.source, "older data")
	assertData(t, newDir, "newer schema + later changes")
	for _, b := range []profilebackup.Manifest{receipt.Backup, rolled.Backup} {
		if _, e = f.backup.Verify(ctx, b.ID); e != nil {
			t.Fatal(e)
		}
	}
	if _, e = f.backup.VerifyStaged(ctx, stage.ID); e != nil {
		t.Fatal("lost staged restore", e)
	}
}
func TestRejectUnverifiedDirectionPrereleaseAndActiveProfile(t *testing.T) {
	f := createFixture(t)
	ctx := context.Background()
	for _, ref := range []kernels.InstallRef{newBeta, unknownRef} {
		if _, e := f.service.Update(ctx, f.profile.ID, f.profile.Revision, ref, false); !errors.Is(e, ErrPrerelease) {
			t.Fatal(e)
		}
	}
	if _, e := f.service.Update(ctx, f.profile.ID, f.profile.Revision, olderRef, true); !errors.Is(e, ErrDirection) {
		t.Fatal(e)
	}
	other := newRef
	other.Kernel = kernels.Camoucat
	if _, e := f.service.Update(ctx, f.profile.ID, f.profile.Revision, other, true); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	if _, e := f.service.Update(ctx, f.profile.ID, f.profile.Revision+1, newRef, false); !errors.Is(e, profiledb.ErrStale) {
		t.Fatal(e)
	}
	lease, e := processes.AcquireStoppedDataLease(f.db.DataRoot(), f.source)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = f.service.Update(ctx, f.profile.ID, f.profile.Revision, newRef, false); e == nil {
		t.Fatal("active profile allowed")
	}
	if e = lease.Close(); e != nil {
		t.Fatal(e)
	}
	original, e := f.db.GetProfile(f.profile.ID)
	if e != nil || original != f.profile {
		t.Fatal(original, e)
	}
	inventory, e := f.backup.Inventory(ctx)
	if e != nil || len(inventory) != 0 {
		t.Fatal(inventory, e)
	}
}
func TestCandidateCorruptionAndCurrentDataChangeBlockPublish(t *testing.T) {
	for _, mode := range []string{"candidate", "current"} {
		t.Run(mode, func(t *testing.T) {
			f := createFixture(t)
			ctx := context.Background()
			f.service.fault = func(phase string) error {
				if phase != "before_publish" {
					return nil
				}
				if mode == "current" {
					put(t, f.source, "sample", "unexpected source change")
				} else {
					dirs, e := os.ReadDir(f.db.DataRoot())
					if e != nil {
						t.Fatal(e)
					}
					for _, d := range dirs {
						if d.Name() != f.profile.DataDirID {
							put(t, filepath.Join(f.db.DataRoot(), d.Name()), "sample", "corrupt candidate")
						}
					}
				}
				return nil
			}
			r, e := f.service.Update(ctx, f.profile.ID, f.profile.Revision, newRef, false)
			if e == nil || r.State != "not_published" {
				t.Fatal(r, e)
			}
			old, e := f.db.GetProfile(f.profile.ID)
			if e != nil || old != f.profile {
				t.Fatal(old, e)
			}
			if _, e = f.backup.Verify(ctx, r.Backup.ID); e != nil {
				t.Fatal(e)
			}
		})
	}
}
func TestVersionCrashHelper(t *testing.T) {
	root := os.Getenv("OPENBROWSER_TEST_VERSION_CHILD")
	if root == "" {
		return
	}
	phase := os.Getenv("OPENBROWSER_TEST_VERSION_PHASE")
	db, e := profiledb.Open(root)
	if e != nil {
		t.Fatal(e)
	}
	p, e := db.GetProfile(os.Getenv("OPENBROWSER_TEST_VERSION_PROFILE"))
	if e != nil {
		t.Fatal(e)
	}
	b, e := profilebackup.New(db)
	if e != nil {
		t.Fatal(e)
	}
	svc, e := New(db, b, fixtureVerifier())
	if e != nil {
		t.Fatal(e)
	}
	svc.fault = func(at string) error {
		if at == phase {
			os.Exit(91)
		}
		return nil
	}
	if os.Getenv("OPENBROWSER_TEST_VERSION_ROLLBACK") == "1" {
		_, e = svc.ApplyRollback(context.Background(), p.ID, p.Revision, os.Getenv("OPENBROWSER_TEST_BACKUP"), os.Getenv("OPENBROWSER_TEST_STAGE"), oldRef, false)
	} else {
		_, e = svc.Update(context.Background(), p.ID, p.Revision, newRef, false)
	}
	t.Fatalf("unreached crash phase %s: %v", phase, e)
}
func TestCrashAtVersionTransitionBoundaries(t *testing.T) {
	for _, phase := range []string{"validated", "backed_up", "candidate_reserved", "candidate_populated", "before_publish", "after_publish"} {
		t.Run(phase, func(t *testing.T) {
			f := createFixture(t)
			if e := f.db.Close(); e != nil {
				t.Fatal(e)
			}
			exe, e := os.Executable()
			if e != nil {
				t.Fatal(e)
			}
			cmd := exec.Command(exe, "-test.run=^TestVersionCrashHelper$", "-test.v")
			cmd.Env = append(os.Environ(), "OPENBROWSER_TEST_VERSION_CHILD="+f.root, "OPENBROWSER_TEST_VERSION_PROFILE="+f.profile.ID, "OPENBROWSER_TEST_VERSION_PHASE="+phase)
			out, e := cmd.CombinedOutput()
			var exited *exec.ExitError
			if !errors.As(e, &exited) || exited.ExitCode() != 91 {
				t.Fatalf("expected abrupt termination %s: %v %s", phase, e, out)
			}
			db, e := profiledb.Open(f.root)
			if e != nil {
				t.Fatal(e)
			}
			defer db.Close()
			p, e := db.GetProfile(f.profile.ID)
			if e != nil {
				t.Fatal(e)
			}
			if phase == "after_publish" {
				if p.KernelDigest != newRef.SHA256 || p.DataDirID == f.profile.DataDirID || p.Revision != f.profile.Revision+1 {
					t.Fatal(p)
				}
			} else if p != f.profile {
				t.Fatal("published early", p)
			}
			assertData(t, f.source, "older data")
			active, e := db.PrepareDataDir(p.ID, p.Revision)
			if e != nil {
				t.Fatal(e)
			}
			assertData(t, active, "older data")
			b, e := profilebackup.New(db)
			if e != nil {
				t.Fatal(e)
			}
			rows, e := b.Inventory(context.Background())
			if e != nil {
				t.Fatal(e)
			}
			want := 1
			if phase == "validated" {
				want = 0
			}
			if len(rows) != want {
				t.Fatal(rows)
			}
			for _, row := range rows {
				if _, e = b.Verify(context.Background(), row.ID); e != nil {
					t.Fatal(e)
				}
			}
			dirs, e := os.ReadDir(db.DataRoot())
			if e != nil {
				t.Fatal(e)
			}
			want = 1
			if phase == "candidate_reserved" || phase == "candidate_populated" || phase == "before_publish" || phase == "after_publish" {
				want = 2
			}
			if len(dirs) != want {
				t.Fatal("lost original/candidate", dirs)
			}
		})
	}
}
func TestOfficialVersionOrdering(t *testing.T) {
	for _, tc := range []struct {
		f    profiledb.Family
		a, b string
		want int
	}{{profiledb.Chromium, "158.0.8127.107", "150.0.7871.186", 1}, {profiledb.Firefox, "v159.0-beta.10", "v159.0-beta.9", 1}, {profiledb.Firefox, "v159.0", "v159.0-rc.1", 1}, {profiledb.Firefox, "v159.0-beta.54", "v160.0-alpha.1", -1}, {profiledb.Firefox, "v159.0", "v159.0.0", 0}} {
		got, ok := compare(tc.f, tc.a, tc.b)
		if !ok || got != tc.want {
			t.Fatal(fmt.Sprint(tc), got, ok)
		}
	}
	if _, ok := compare(profiledb.Firefox, "fonts-v2", "v159.0"); ok {
		t.Fatal("accepted non-browser release")
	}
}

func TestCrashAtRollbackTransitionBoundaries(t *testing.T) {
	for _, phase := range []string{"validated", "backed_up", "candidate_reserved", "candidate_populated", "before_publish", "after_publish"} {
		t.Run(phase, func(t *testing.T) {
			f := createFixture(t)
			ctx := context.Background()
			up, e := f.service.Update(ctx, f.profile.ID, f.profile.Revision, newRef, false)
			if e != nil {
				t.Fatal(e)
			}
			current := up.After
			newDir, e := f.db.PrepareDataDir(current.ID, current.Revision)
			if e != nil {
				t.Fatal(e)
			}
			put(t, newDir, "sample", "new schema")
			staged, e := f.service.StageRollback(ctx, current.ID, current.Revision, up.Backup.ID, oldRef, false)
			if e != nil {
				t.Fatal(e)
			}
			if e = f.db.Close(); e != nil {
				t.Fatal(e)
			}
			exe, e := os.Executable()
			if e != nil {
				t.Fatal(e)
			}
			cmd := exec.Command(exe, "-test.run=^TestVersionCrashHelper$", "-test.v")
			cmd.Env = append(os.Environ(), "OPENBROWSER_TEST_VERSION_CHILD="+f.root, "OPENBROWSER_TEST_VERSION_PROFILE="+current.ID, "OPENBROWSER_TEST_VERSION_PHASE="+phase, "OPENBROWSER_TEST_VERSION_ROLLBACK=1", "OPENBROWSER_TEST_BACKUP="+up.Backup.ID, "OPENBROWSER_TEST_STAGE="+staged.ID)
			out, e := cmd.CombinedOutput()
			var exited *exec.ExitError
			if !errors.As(e, &exited) || exited.ExitCode() != 91 {
				t.Fatalf("expected abrupt termination %s: %v %s", phase, e, out)
			}
			db, e := profiledb.Open(f.root)
			if e != nil {
				t.Fatal(e)
			}
			defer db.Close()
			p, e := db.GetProfile(current.ID)
			if e != nil {
				t.Fatal(e)
			}
			active, e := db.PrepareDataDir(p.ID, p.Revision)
			if e != nil {
				t.Fatal(e)
			}
			if phase == "after_publish" {
				if p.KernelDigest != oldRef.SHA256 || p.DataDirID == current.DataDirID || p.DataDirID == f.profile.DataDirID || p.Revision != current.Revision+1 {
					t.Fatal(p)
				}
				assertData(t, active, "older data")
			} else {
				if p != current {
					t.Fatal("rollback published early", p)
				}
				assertData(t, active, "new schema")
			}
			assertData(t, f.source, "older data")
			assertData(t, newDir, "new schema")
			b, e := profilebackup.New(db)
			if e != nil {
				t.Fatal(e)
			}
			if _, e = b.VerifyStaged(ctx, staged.ID); e != nil {
				t.Fatal(e)
			}
			rows, e := b.Inventory(ctx)
			if e != nil {
				t.Fatal(e)
			}
			want := 2
			if phase == "validated" {
				want = 1
			}
			if len(rows) != want {
				t.Fatal(rows)
			}
			for _, row := range rows {
				if _, e = b.Verify(ctx, row.ID); e != nil {
					t.Fatal(e)
				}
			}
		})
	}
}

func TestExplicitUnknownChannelAcceptanceAndStageStaleness(t *testing.T) {
	ctx := context.Background()
	f := createFixture(t)
	r, e := f.service.Update(ctx, f.profile.ID, f.profile.Revision, unknownRef, true)
	if e != nil {
		t.Fatal(e)
	}
	current := r.After
	stage, e := f.service.StageRollback(ctx, current.ID, current.Revision, r.Backup.ID, oldRef, false)
	if e != nil {
		t.Fatal(e)
	}
	d := current.ProfileDraft
	d.Name = "Explicit rename"
	renamed, e := f.db.UpdateProfile(current.ID, current.Revision, d)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = f.service.ApplyRollback(ctx, renamed.ID, renamed.Revision, r.Backup.ID, stage.ID, oldRef, false); e == nil {
		t.Fatal("applied stale stage")
	}
}
