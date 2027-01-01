//go:build windows

package kernels

import (
	"context"
	"errors"
	"os"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Windows does not permit renaming a directory with open descendant
// handles, even if the descendants share DELETE. A separate source-only
// rename handle pins the exact verified stage while all its other handles
// are closed. The destination is relative to the independently pinned
// versions directory, and ReplaceIfExists is FALSE.
// https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_file_rename_information
func (st *installStage) renamePrepared(ctx context.Context, name string) error {
	if err := st.checkReady(st.name); err != nil {
		return err
	}
	parent, err := st.versions.Open(".")
	if err != nil {
		return err
	}
	defer parent.Close()
	parentInfo, err := parent.Stat()
	if err != nil || !sameDirectory(parentInfo, st.store.versionsInfo) {
		return errors.Join(errStageOwnership, err)
	}
	source, err := openStageRenameHandle(parent, st.name, st.info)
	if err != nil {
		return err
	}
	defer source.Close()
	if err := st.checkReady(st.name); err != nil {
		return err
	}
	// After releasing the original handles, recursive cleanup is no longer
	// an authorized action. Even a failed rename retains the private stage.
	st.preserve = true
	if err := st.close(); err != nil {
		return err
	}
	if err := st.checkReleasedSource(parent, source, st.name); err != nil {
		return err
	}
	if _, err := st.versions.Lstat(name); !errors.Is(err, os.ErrNotExist) {
		if err == nil {
			err = errors.New("install generation already exists")
		}
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := renameStageHandleWithoutReplace(parent, source, name); err != nil {
		// A failed synchronous rename is not a receipt. If the source or
		// destination cannot be observed as unchanged/absent, the caller
		// must reconcile instead of automatically retrying the install.
		check := st.checkReleasedSource(parent, source, st.name)
		if _, targetErr := st.versions.Lstat(name); check != nil || !errors.Is(targetErr, os.ErrNotExist) {
			return errors.Join(ErrInstallPublicationUnconfirmed, err, check)
		}
		return err
	}
	st.renamed = true
	if err := st.checkReleasedSource(parent, source, name); err != nil {
		return err
	}
	// A new entry at the old name could be an unrelated substituted stage.
	// Do not touch it or return an authoritative receipt for that outcome.
	if _, err := st.versions.Lstat(st.name); !errors.Is(err, os.ErrNotExist) {
		return errors.Join(errStageOwnership, err)
	}
	// Reopen descendants only after the rename, prove they are the very
	// same objects, and verify exact authored manifest bytes. Install then
	// independently rehashes the full visible payload even on cancellation.
	st.dir, err = st.versions.OpenRoot(name)
	if err != nil {
		return err
	}
	if err := st.check(name); err != nil {
		return err
	}
	st.payload, err = st.dir.OpenRoot("payload")
	if err != nil {
		return err
	}
	if err := exactDirectory(st.dir, "payload", st.payload, st.payloadInfo); err != nil {
		return err
	}
	st.manifest, err = st.dir.Open("install.json")
	if err != nil {
		return err
	}
	return st.checkReady(name)
}

func (st *installStage) checkReleasedSource(parent, source *os.File, name string) error {
	if err := st.store.checkInstallRoots(st.root, st.versions); err != nil {
		return err
	}
	parentInfo, err := parent.Stat()
	if err != nil || !sameDirectory(parentInfo, st.store.versionsInfo) {
		return errors.Join(errStageOwnership, err)
	}
	actual, err := source.Stat()
	if err != nil || !sameDirectory(actual, st.info) {
		return errors.Join(errStageOwnership, err)
	}
	named, err := st.versions.Lstat(name)
	if err != nil || !sameDirectory(named, actual) {
		return errors.Join(errStageOwnership, err)
	}
	return nil
}

func directStageName(name string) bool {
	return safeComponent(name) && !strings.ContainsAny(name, `/\`)
}

func windowsStageError(err error) error {
	if nt, ok := err.(windows.NTStatus); ok {
		return nt.Errno()
	}
	return err
}

// This uses the same documented NT relative-file machinery as Go's Windows
// os.Root implementation. No absolute filename or path reopening is used.
func openStageRenameHandle(parent *os.File, name string, expected os.FileInfo) (*os.File, error) {
	if !directStageName(name) {
		return nil, errStageOwnership
	}
	ntName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return nil, err
	}
	oa := windows.OBJECT_ATTRIBUTES{Length: uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})),
		RootDirectory: windows.Handle(parent.Fd()), ObjectName: ntName,
		Attributes: windows.OBJ_CASE_INSENSITIVE | windows.OBJ_DONT_REPARSE}
	var h windows.Handle
	var ios windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(&h, windows.DELETE|windows.FILE_READ_ATTRIBUTES|windows.SYNCHRONIZE, &oa, &ios, nil,
		windows.FILE_ATTRIBUTE_NORMAL, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		windows.FILE_OPEN, windows.FILE_DIRECTORY_FILE|windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT, 0, 0)
	runtime.KeepAlive(parent)
	if err != nil {
		return nil, windowsStageError(err)
	}
	var native windows.ByHandleFileInformation
	if err = windows.GetFileInformationByHandle(h, &native); err != nil || native.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 ||
		native.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || native.FileIndexHigh == 0 && native.FileIndexLow == 0 {
		return nil, errors.Join(errStageOwnership, err, windows.CloseHandle(h))
	}
	f := os.NewFile(uintptr(h), "verified-stage-rename")
	if f == nil {
		return nil, errors.Join(errStageOwnership, windows.CloseHandle(h))
	}
	actual, err := f.Stat()
	if err != nil || !sameDirectory(actual, expected) {
		return nil, errors.Join(errStageOwnership, err, f.Close())
	}
	return f, nil
}

// FILE_RENAME_INFORMATION's first field is BOOLEAN (or the zero-valued
// ULONG union on newer Windows); the native HANDLE alignment differs on
// x86 and x64. Go's aligned struct + Offsetof gives the exact byte layout.
// The destination consists of a single UTF-16 leaf relative to parent.
type stageRenameInformation struct {
	ReplaceIfExists uint32
	RootDirectory   windows.Handle
	FileNameLength  uint32
	FileName        [256]uint16
}

func renameStageHandleWithoutReplace(parent, source *os.File, name string) error {
	if !directStageName(name) {
		return errStageOwnership
	}
	utf16, err := windows.UTF16FromString(name)
	if err != nil || len(utf16) <= 1 || len(utf16)-1 > len(stageRenameInformation{}.FileName) {
		return errors.Join(errStageOwnership, err)
	}
	info := stageRenameInformation{RootDirectory: windows.Handle(parent.Fd()), FileNameLength: uint32(2 * (len(utf16) - 1))}
	copy(info.FileName[:], utf16[:len(utf16)-1])
	var ios windows.IO_STATUS_BLOCK
	n := uint32(unsafe.Offsetof(info.FileName)) + info.FileNameLength
	err = windows.NtSetInformationFile(windows.Handle(source.Fd()), &ios, (*byte)(unsafe.Pointer(&info)), n, windows.FileRenameInformation)
	runtime.KeepAlive(parent)
	runtime.KeepAlive(source)
	return windowsStageError(err)
}
