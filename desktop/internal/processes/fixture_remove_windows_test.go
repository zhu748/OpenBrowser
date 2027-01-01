//go:build windows

package processes

import (
	"errors"
	"fmt"
	"os"
	"syscall"
	"testing"
	"time"
)

func removeFixtureImageAfterConfirmedExit(path string) error {
	// GitHub's native Windows runner occasionally returns ACCESS_DENIED
	// immediately after the owned job reaches zero and the child releases
	// its file lease, but subsequent TempDir removal succeeds. Image-section
	// rundown or scanner sharing can lag process completion. Do not change
	// production stop semantics or retry a deletion before the independent
	// process-death assertions in the caller have passed.
	return retryFixtureImageRemove(func() error { return os.Remove(path) }, 2*time.Second)
}

func retryFixtureImageRemove(remove func() error, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		err := remove()
		if err == nil {
			return nil
		}
		// DeleteFileW can report these for an executable image held briefly
		// by system cleanup or another file handle. No retry for missing path,
		// invalid arguments, read-only filesystem, etc.
		if !errors.Is(err, syscall.ERROR_ACCESS_DENIED) && !errors.Is(err, syscall.Errno(32)) {
			return err
		}
		if !time.Now().Before(deadline) {
			return fmt.Errorf("Windows fixture image remained locked after %s: %w", timeout, err)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestWindowsFixtureImageRetryOnlyExpectedSharingErrors(t *testing.T) {
	transient := []error{&os.PathError{Op: "remove", Path: "fixture.exe", Err: syscall.ERROR_ACCESS_DENIED}, &os.PathError{Op: "remove", Path: "fixture.exe", Err: syscall.Errno(32)}, nil}
	attempts := 0
	if err := retryFixtureImageRemove(func() error { v := transient[attempts]; attempts++; return v }, time.Second); err != nil || attempts != 3 {
		t.Fatalf("transient retry: %d, %v", attempts, err)
	}
	attempts = 0
	missing := &os.PathError{Op: "remove", Path: "fixture.exe", Err: syscall.ERROR_FILE_NOT_FOUND}
	if err := retryFixtureImageRemove(func() error { attempts++; return missing }, time.Second); !errors.Is(err, syscall.ERROR_FILE_NOT_FOUND) || attempts != 1 {
		t.Fatalf("unexpected error retried or suppressed: %d, %v", attempts, err)
	}
	if err := retryFixtureImageRemove(func() error { return syscall.Errno(32) }, 0); !errors.Is(err, syscall.Errno(32)) {
		t.Fatalf("persistent sharing error suppressed: %v", err)
	}
}
