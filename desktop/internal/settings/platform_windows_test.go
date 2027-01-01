//go:build windows

package settings

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestRetrySharingPolicy(t *testing.T) {
	sharing := &os.PathError{Op: "open", Path: stateName, Err: syscall.Errno(32)}
	for _, test := range []struct {
		err   error
		calls int
		want  error
	}{
		{sharing, 3, nil},
		{os.ErrPermission, 1, os.ErrPermission},
		{os.ErrNotExist, 1, os.ErrNotExist},
	} {
		calls := 0
		err := retrySharing(func() error {
			calls++
			if calls == 3 {
				return nil
			}
			return test.err
		})
		if calls != test.calls || !errors.Is(err, test.want) {
			t.Fatalf("retry %v: calls %d, error %v", test.err, calls, err)
		}
	}
	started := time.Now()
	if err := retrySharing(func() error { return sharing }); !errors.Is(err, sharing) {
		t.Fatal(err)
	}
	if elapsed := time.Since(started); elapsed > 5*time.Second || elapsed < time.Second {
		t.Fatal("unexpected retry duration", elapsed)
	}
}

func TestReadSurvivesTransientSharingViolation(t *testing.T) {
	s, dir := openNew(t)
	name, e := syscall.UTF16PtrFromString(filepath.Join(dir, stateName))
	if e != nil {
		t.Fatal(e)
	}
	// An external app that requests read access without any sharing mode
	// makes actual snapshot opens temporarily fail with error 32.
	h, e := syscall.CreateFile(name, syscall.GENERIC_READ, 0, nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if e != nil {
		t.Fatal(e)
	}
	closed := make(chan error, 1)
	go func() { time.Sleep(100 * time.Millisecond); closed <- syscall.CloseHandle(h) }()
	p, e := s.Get()
	if x := <-closed; x != nil {
		t.Fatal(x)
	}
	if e != nil || p.Revision != 1 || p.Theme != "system" || p.Locale != "system" {
		t.Fatal(p, e)
	}
}

func TestSettingsSharingRetryRevalidatesPriorAndStage(t *testing.T) {
	for _, kind := range []string{"unchanged", "prior", "stage"} {
		t.Run(kind, func(t *testing.T) {
			s, dir := openNew(t)
			realRename := s.rename
			calls := 0
			s.rename = func(r *os.Root, a, b string) error {
				calls++
				if calls == 1 {
					if kind != "unchanged" {
						name := stateName
						if kind == "stage" {
							name = stageName
						}
						path := filepath.Join(dir, name)
						body, e := os.ReadFile(path)
						if e != nil {
							return e
						}
						// Whitespace changes the exact bytes without changing
						// decoded revision/theme/locale.
						if e = os.WriteFile(path, append(body, ' '), 0600); e != nil {
							return e
						}
					}
					return syscall.Errno(32)
				}
				return realRename(r, a, b)
			}
			got, e := s.Update(1, "dark", "ru")
			if kind == "unchanged" {
				if e != nil || calls != 2 || got.Revision != 2 {
					t.Fatal(got, e, calls)
				}
			} else if got != (Preferences{}) || !errors.Is(e, ErrCorrupt) || calls != 1 {
				t.Fatal("sharing retry did not revalidate identity and bytes", got, e, calls)
			}
		})
	}
}
