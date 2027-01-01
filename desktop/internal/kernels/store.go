package kernels

import (
	"context"
	"crypto/sha256"
	"debug/elf"
	"debug/macho"
	"debug/pe"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// InstallRef identifies immutable installed bytes. Neither a tag nor a profile
// may supersede an installed generation in place.
var ErrDurabilityUncertain = errors.New("change published; disk durability could not be confirmed")
var ErrReleaseIdentityConflict = errors.New("archive already installed under a different release identity")
var ErrInstallPublicationUnconfirmed = errors.New("kernel generation publication could not be confirmed")

type InstallRef struct {
	Kernel KernelID `json:"kernel"`
	SHA256 string   `json:"sha256"`
}
type Installed struct {
	PrereleaseKnown bool       `json:"prereleaseKnown"`
	Prerelease      bool       `json:"prerelease"`
	Integrity       string     `json:"integrity,omitempty"`
	Diagnostic      string     `json:"diagnostic,omitempty"`
	TreeSHA256      string     `json:"treeSHA256"`
	Ref             InstallRef `json:"ref"`
	Tag             string     `json:"tag"`
	Platform        Platform   `json:"platform"`
	Executable      string     `json:"executable"`
	AssetName       string     `json:"assetName"`
	CreatedAt       time.Time  `json:"createdAt"`
}
type Pin struct {
	Current  InstallRef  `json:"current"`
	Previous *InstallRef `json:"previous,omitempty"`
}
type Store struct {
	commitSync             func(string) error // optional final flush fault hook
	beforePublish          func(string) error // optional stage substitution fault hook
	dir                    string
	cache                  *Cache
	rootInfo, versionsInfo os.FileInfo
}

func NewStore(dir string, cache *Cache) (*Store, error) {
	if cache == nil || !filepath.IsAbs(dir) {
		return nil, errors.New("store requires cache and absolute application-owned directory")
	}
	if e := os.MkdirAll(dir, 0700); e != nil {
		return nil, e
	}
	fi, e := os.Lstat(dir)
	if e != nil {
		return nil, e
	}
	if !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 || !privateRoot(fi) {
		return nil, errors.New("invalid install directory")
	}
	root, e := os.OpenRoot(dir)
	if e != nil {
		return nil, e
	}
	defer root.Close()
	rootInfo, e := root.Stat(".")
	if e != nil {
		return nil, e
	}
	if e := exactStoreRoot(dir, root, rootInfo); e != nil {
		return nil, e
	}
	for _, sub := range []string{"versions", "pins", "locks"} {
		if e := root.MkdirAll(sub, 0700); e != nil {
			return nil, e
		}
		fi, err := root.Lstat(sub)
		if err != nil {
			return nil, err
		}
		if !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 || !privateRoot(fi) {
			return nil, errors.New("unsafe kernel store subdirectory")
		}

	}
	versionsInfo, e := root.Lstat("versions")
	if e != nil {
		return nil, e
	}
	if !privateDirectory(versionsInfo) {
		return nil, errStageOwnership
	}
	if err := syncOwnedDir(root, "."); err != nil {
		return nil, err
	}
	if err := exactStoreRoot(dir, root, rootInfo); err != nil {
		return nil, err
	}
	return &Store{dir: dir, cache: cache, rootInfo: rootInfo, versionsInfo: versionsInfo}, nil
}
func refName(ref InstallRef) (string, error) {
	if _, e := repository(ref.Kernel); e != nil {
		return "", e
	}
	if !shaDigest.MatchString("sha256:" + ref.SHA256) {
		return "", errors.New("invalid install digest")
	}
	return string(ref.Kernel) + "-" + ref.SHA256, nil
}
func lockAt(ctx context.Context, root *os.Root, path string) (*os.File, error) {
	f, e := root.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return nil, e
	}
	for {
		if e = ctx.Err(); e != nil {
			break
		}
		ok, err := tryLock(f)
		if err != nil {
			e = err
			break
		}
		if ok {
			return f, nil
		}
		if e = waitContext(ctx, 125*time.Millisecond); e != nil {
			break
		}
	}
	_ = f.Close()
	return nil, e
}
func readJSON(root *os.Root, path string, dst any) error {
	f, e := root.Open(path)
	if e != nil {
		return e
	}
	defer f.Close()
	b, e := io.ReadAll(io.LimitReader(f, 16385))
	if e != nil {
		return e
	}
	if len(b) > 16384 {
		return errors.New("oversized store metadata")
	}
	return json.Unmarshal(b, dst)
}
func writeNewJSON(root *os.Root, path string, v any) error {
	f, e := root.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return e
	}
	e = json.NewEncoder(f).Encode(v)
	if e == nil {
		e = f.Sync()
	}
	ce := f.Close()
	if e != nil {
		return e
	}
	return ce
}
func binaryRank(id KernelID, file string, p Platform) int {
	base := filepath.Base(file)
	if p.OS == "windows" {
		if !strings.HasSuffix(base, ".exe") {
			return 0
		}
		base = strings.TrimSuffix(base, ".exe")
	}
	if p.OS == "darwin" && !strings.Contains("/"+filepath.ToSlash(file), ".app/Contents/MacOS/") {
		return 0
	}
	switch id {
	case FingerprintChromium:
		switch base {
		case "chrome", "Chromium", "kernel.AppImage":
			return 3
		}
	case Camoucat:
		switch base {
		case "camoucat-bin", "camoufox-bin":
			return 3
		case "camoucat", "camoufox", "Camoucat", "Camoufox":
			return 2
		}
	}
	return 0
}
func correctBinary(root *os.Root, path string, p Platform) bool {
	f, e := root.Open(path)
	if e != nil {
		return false
	}
	defer f.Close()
	switch p.OS {
	case "linux":
		b, e := elf.NewFile(f)
		if e != nil {
			return false
		}
		if b.Type != elf.ET_EXEC && b.Type != elf.ET_DYN {
			return false
		}
		return (p.Arch == "amd64" && b.Machine == elf.EM_X86_64) || (p.Arch == "arm64" && b.Machine == elf.EM_AARCH64) || (p.Arch == "386" && b.Machine == elf.EM_386)
	case "windows":
		b, e := pe.NewFile(f)
		if e != nil {
			return false
		}
		if b.Characteristics&pe.IMAGE_FILE_DLL != 0 || b.Characteristics&pe.IMAGE_FILE_EXECUTABLE_IMAGE == 0 {
			return false
		}
		return (p.Arch == "amd64" && b.Machine == pe.IMAGE_FILE_MACHINE_AMD64) || (p.Arch == "386" && b.Machine == pe.IMAGE_FILE_MACHINE_I386) || (p.Arch == "arm64" && b.Machine == pe.IMAGE_FILE_MACHINE_ARM64)
	case "darwin":
		good := func(cpu macho.Cpu) bool {
			return (p.Arch == "amd64" && cpu == macho.CpuAmd64) || (p.Arch == "arm64" && cpu == macho.CpuArm64)
		}
		if b, e := macho.NewFile(f); e == nil {
			return b.Type == macho.TypeExec && good(b.Cpu)
		}
		if b, e := macho.NewFatFile(f); e == nil {
			for _, a := range b.Arches {
				if a.Type == macho.TypeExec && good(a.Cpu) {
					return true
				}
			}
		}
	}
	return false
}
func discover(ctx context.Context, root *os.Root, id KernelID, p Platform) (string, error) {
	chosen := ""
	rank := 0
	ambiguous := false
	err := walkKernelTree(ctx, root, func(path string, info os.FileInfo) error {
		if !info.Mode().IsRegular() {
			return nil
		}
		rank2 := binaryRank(id, path, p)
		if rank2 == 0 || rank2 < rank || !correctBinary(root, filepath.FromSlash(path), p) {
			return nil
		}
		if rank2 == rank {
			ambiguous = true
		} else {
			chosen = path
			rank = rank2
			ambiguous = false
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	if chosen == "" || ambiguous {
		return "", errors.New("missing or ambiguous native browser executable")
	}
	return chosen, nil
}
func inspect(root *os.Root, ref InstallRef) (Installed, error) {
	name, e := refName(ref)
	if e != nil {
		return Installed{}, e
	}
	gen, e := root.OpenRoot(filepath.Join("versions", name))
	if e != nil {
		return Installed{}, e
	}
	defer gen.Close()
	var m Installed
	if e = readJSON(gen, "install.json", &m); e != nil {
		return Installed{}, fmt.Errorf("incomplete generation: %v", e)
	}
	if !shaDigest.MatchString("sha256:"+m.TreeSHA256) || m.Ref != ref || !validTag(ref.Kernel, m.Tag) || m.Platform != HostPlatform() || !portablePath(m.Executable) || binaryRank(ref.Kernel, m.Executable, m.Platform) == 0 || !correctBinary(gen, filepath.Join("payload", filepath.FromSlash(m.Executable)), m.Platform) {
		return Installed{}, errors.New("installed generation failed validation")
	}
	if strings.Contains(m.Tag, "-") {
		m.Prerelease = true
		m.PrereleaseKnown = true
	}
	m.Integrity = "unverified"
	m.Diagnostic = ""
	return m, nil
}
func (s *Store) Inspect(ref InstallRef) (Installed, error) {
	root, e := os.OpenRoot(s.dir)
	if e != nil {
		return Installed{}, e
	}
	defer root.Close()
	return inspect(root, ref)
}
func (s *Store) Executable(ref InstallRef) (string, error) {
	return s.CheckedExecutable(context.Background(), ref)
}
func (s *Store) CheckedExecutable(ctx context.Context, ref InstallRef) (string, error) {
	m, e := s.Verify(ctx, ref)
	if e != nil {
		return "", e
	}
	if _, e = s.checkInstalledLaunchPath(ctx, m); e != nil {
		return "", e
	}
	name, _ := refName(ref)
	return filepath.Join(s.dir, "versions", name, "payload", filepath.FromSlash(m.Executable)), nil
}

const archiveSnapshotName = ".archive-snapshot"

// snapshotArchive isolates the parser from the mutable cache even when someone
// changes an existing cache inode after verification. The scratch object is
// created exclusively in the new private staging directory, then immediately
// unlinked (Windows may defer deletion until the last handle closes). The
// parser only receives this descriptor, never any cache or scratch pathname.
//
// One extra compressed-asset-sized file is the maximum scratch allocation per
// install. The byte limit applies even to a concurrently growing source;
// failed writes/flushes (including disk-full or quota errors) are fatal before
// publication, not a reason to use unverified bytes instead.
func snapshotArchive(ctx context.Context, stage *os.Root, source *os.File, a Asset) (*os.File, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if a.Size <= 0 || a.Size > maxAssetBytes {
		return nil, ErrIntegrity
	}
	before, err := source.Stat()
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() || before.Size() != a.Size {
		return nil, ErrIntegrity
	}
	scratch, err := stage.OpenFile(archiveSnapshotName, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	fail := func(err error) (*os.File, error) { return nil, errors.Join(err, scratch.Close()) }
	if err := stage.Remove(archiveSnapshotName); err != nil {
		return fail(err)
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(scratch, h), contextReader{ctx, io.NewSectionReader(source, 0, a.Size)})
	if err != nil {
		return fail(err)
	}
	after, err := source.Stat()
	if err != nil {
		return fail(err)
	}
	if n != a.Size || hex.EncodeToString(h.Sum(nil)) != a.SHA256 || !archiveInfoMatches(before, after, a.Size) {
		return fail(ErrIntegrity)
	}
	// A digest over copied bytes establishes the source; flush any delayed
	// allocation/write errors, then independently verify the descriptor before
	// the parser and again after it finishes. The scratch is never published.
	if err := scratch.Sync(); err != nil {
		return fail(err)
	}
	if err := verifyArchiveFile(ctx, scratch, a); err != nil {
		return fail(err)
	}
	return scratch, nil
}

// Install unpacks beside existing generations and publishes one complete
// generation by same-filesystem rename. It does not change any profile pin.
func (s *Store) Install(ctx context.Context, v Version, notify Progress) (installed Installed, retErr error) {
	p := HostPlatform()
	ref := InstallRef{v.Kernel, v.Asset.SHA256}
	name, e := refName(ref)
	if e != nil {
		return Installed{}, e
	}
	if v.publishedAsset == nil || *v.publishedAsset != v.Asset || v.Prerelease != v.publishedPrerelease || v.Asset.Format == "" || v.Asset.Format != formatFor(v.Kernel, v.Tag, v.Asset.Name, p) {
		return Installed{}, errors.New("catalog entry does not match host platform")
	}
	root, e := os.OpenRoot(s.dir)
	if e != nil {
		return Installed{}, e
	}
	defer root.Close()
	versions, e := s.openInstallVersions(root)
	if e != nil {
		return Installed{}, e
	}
	defer versions.Close()
	lock, e := lockAt(ctx, root, filepath.Join("locks", name))
	if e != nil {
		return Installed{}, e
	}
	defer lock.Close()
	if e := s.checkInstallRoots(root, versions); e != nil {
		return Installed{}, e
	}
	if m, e := inspect(root, ref); e == nil {
		if m.Tag != v.Tag || m.AssetName != v.Asset.Name {
			return Installed{}, ErrReleaseIdentityConflict
		}
		if err := verify(ctx, root, m); err != nil {
			return Installed{}, err
		}
		if e := s.checkInstallRoots(root, versions); e != nil {
			return Installed{}, e
		}
		m.Integrity = "verified"
		return m, nil
	} else if !errors.Is(e, os.ErrNotExist) {
		return Installed{}, e
	}
	source, e := s.cache.fetchVerified(ctx, v, notify)
	if e != nil {
		return Installed{}, e
	}
	defer source.Close()
	// All staging operations use opened root-relative directories. If their
	// ownership becomes uncertain, retain the inaccessible stage instead of
	// deleting by the old absolute path.
	stage, e := newInstallStage(s, root, versions)
	if e != nil {
		return Installed{}, e
	}
	defer func() {
		if !stage.renamed && !stage.preserve {
			retErr = errors.Join(retErr, stage.cleanup())
		}
		_ = stage.close()
	}()
	staged := stage.dir
	archive, e := snapshotArchive(ctx, staged, source, v.Asset)
	e = errors.Join(e, source.Close())
	if e != nil {
		if archive != nil {
			e = errors.Join(e, archive.Close())
		}
		return Installed{}, e
	}
	defer archive.Close()
	payload, e := stage.openPayload()
	if e != nil {
		return Installed{}, e
	}
	var entry, treeDigest string
	func() {
		switch v.Asset.Format {
		case "zip":
			e = extractZIPFile(ctx, archive, v.Asset.Size, payload)
		case "tar.xz":
			e = extractXZFile(ctx, archive, v.Asset.Size, payload)
		case "appimage":
			e = newTree(ctx, payload).file("kernel.AppImage", v.Asset.Size, 0755, io.NewSectionReader(archive, 0, v.Asset.Size))
		default:
			e = errors.New("unsupported package format")
		}
		if e == nil {
			e = verifyArchiveFile(ctx, archive, v.Asset)
		}
		// A staged archive is strictly transient, never part of a generation.
		// Check closure/deletion before discovery, hashing or publishing payload.
		e = errors.Join(e, archive.Close())
		if _, err := staged.Lstat(archiveSnapshotName); !errors.Is(err, os.ErrNotExist) {
			if err == nil {
				err = errors.New("temporary archive remained in staging directory")
			}
			e = errors.Join(e, err)
		}
		if e == nil {
			entry, e = discover(ctx, payload, v.Kernel, p)
		}
		if e == nil && p.OS != "windows" {
			e = payload.Chmod(filepath.FromSlash(entry), 0755)
		}
		if e == nil {
			treeDigest, e = treeHash(ctx, payload)
		}
	}()
	if e != nil {
		return Installed{}, e
	}
	m := Installed{Prerelease: v.Prerelease, PrereleaseKnown: true, TreeSHA256: treeDigest, Ref: ref, Tag: v.Tag, Platform: p, Executable: entry, AssetName: v.Asset.Name, CreatedAt: time.Now().UTC()}
	if e = stage.check(stage.name); e != nil {
		return Installed{}, e
	}
	if e = stage.writeManifest(m); e != nil {
		return Installed{}, e
	}
	// The commit manifest is already synced. Flush directory entries leaf-first
	// before publishing; every extracted regular file was flushed before close.
	var dirs []string
	if e = walkKernelTree(ctx, payload, func(name string, info os.FileInfo) error {
		if info.IsDir() {
			dirs = append(dirs, name)
		}
		return nil
	}); e != nil {
		return Installed{}, e
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		if e = syncOwnedDir(payload, filepath.FromSlash(dirs[i])); e != nil {
			return Installed{}, e
		}
	}
	if e = syncOwnedDir(staged, "."); e != nil {
		return Installed{}, e
	}
	if s.beforePublish != nil {
		if e = s.beforePublish(stage.name); e != nil {
			return Installed{}, e
		}
	}
	if e = ctx.Err(); e != nil {
		return Installed{}, e
	}
	if e = stage.verifyPayload(ctx, stage.name, m.TreeSHA256); e != nil {
		return Installed{}, e
	}
	if _, e = versions.Lstat(name); !errors.Is(e, os.ErrNotExist) {
		if e == nil {
			e = errors.New("install generation already exists")
		}
		return Installed{}, e
	}
	if e = ctx.Err(); e != nil {
		return Installed{}, e
	}
	// Both stage and destination are direct names in the pinned versions root.
	// Keep the stage and payload handles open through rename and verify that the
	// published name refers to the exact same stage. A successful rename alone
	// is not sufficient evidence of publication if a directory was substituted.
	if e = versions.Rename(stage.name, name); e != nil {
		return Installed{}, e
	}
	stage.renamed = true
	if e = stage.checkReady(name); e != nil {
		return Installed{}, errors.Join(ErrInstallPublicationUnconfirmed, e)
	}
	if s.commitSync != nil {
		e = s.commitSync(filepath.Join(s.dir, "versions"))
	}
	if e == nil {
		e = syncOwnedDir(versions, ".")
	}
	// Publication crossed the atomic rename. A cancellation now must neither
	// masquerade as an ordinary failed/canceled pre-publication operation nor
	// skip checking the actual visible payload. Bound this reconciliation
	// independently of the canceled request.
	confirm, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Minute)
	defer cancel()
	if err := stage.verifyPayload(confirm, name, m.TreeSHA256); err != nil {
		return Installed{}, errors.Join(ErrInstallPublicationUnconfirmed, e, err)
	}
	m.Integrity = "verified"
	if e != nil {
		return m, fmt.Errorf("%w: %v", ErrDurabilityUncertain, e)
	}
	return m, nil
}
func profileKey(id string) (string, error) {
	if len(id) == 0 || len(id) > 512 {
		return "", errors.New("invalid profile identifier")
	}
	sum := sha256.Sum256([]byte(id))
	return hex.EncodeToString(sum[:]), nil
}
func (s *Store) ReadPin(id string) (Pin, error) {
	key, e := profileKey(id)
	if e != nil {
		return Pin{}, e
	}
	r, e := os.OpenRoot(s.dir)
	if e != nil {
		return Pin{}, e
	}
	defer r.Close()
	var p Pin
	e = readJSON(r, filepath.Join("pins", key+".json"), &p)
	if e == nil {
		_, e = inspect(r, p.Current)
	}
	return p, e
}

// SetPin affects subsequent launches only; it never overwrites a running
// kernel. Switching an existing profile between engine families is rejected.
func (s *Store) SetPin(ctx context.Context, id string, ref InstallRef) (Pin, error) {
	return s.changePin(ctx, id, &ref)
}
func (s *Store) Rollback(ctx context.Context, id string) (Pin, error) {
	return s.changePin(ctx, id, nil)
}
func (s *Store) changePin(ctx context.Context, id string, ref *InstallRef) (Pin, error) {
	key, e := profileKey(id)
	if e != nil {
		return Pin{}, e
	}
	root, e := os.OpenRoot(s.dir)
	if e != nil {
		return Pin{}, e
	}
	defer root.Close()
	lock, e := lockAt(ctx, root, filepath.Join("locks", "pin-"+key))
	if e != nil {
		return Pin{}, e
	}
	defer lock.Close()
	path := filepath.Join("pins", key+".json")
	var old Pin
	e = readJSON(root, path, &old)
	exists := e == nil
	if e != nil && !errors.Is(e, os.ErrNotExist) {
		return Pin{}, e
	}
	if ref == nil {
		if !exists || old.Previous == nil {
			return Pin{}, errors.New("no previous pin")
		}
		ref = old.Previous
	}
	target, err := inspect(root, *ref)
	if err != nil {
		return Pin{}, err
	}
	if err = verify(ctx, root, target); err != nil {
		return Pin{}, err
	}
	if exists {
		if old.Current.Kernel != ref.Kernel {
			return Pin{}, errors.New("cannot reuse a profile with a different browser family")
		}
		if old.Current == *ref {
			return old, nil
		}
	}
	next := Pin{Current: *ref}
	if exists {
		next.Previous = &old.Current
	}
	f, e := os.CreateTemp(filepath.Join(s.dir, "pins"), ".pin-")
	if e != nil {
		return Pin{}, e
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	e = json.NewEncoder(f).Encode(next)
	if e == nil {
		e = f.Sync()
	}
	ce := f.Close()
	if e != nil {
		return Pin{}, e
	}
	if ce != nil {
		return Pin{}, ce
	}
	if e = ctx.Err(); e != nil {
		return Pin{}, e
	}
	if e = root.Rename(filepath.Join("pins", filepath.Base(tmp)), path); e != nil {
		return Pin{}, e
	}
	if s.commitSync != nil {
		e = s.commitSync(filepath.Join(s.dir, "pins"))
	}
	if e == nil {
		e = syncOwnedDir(root, "pins")
	}
	if e != nil {
		return next, fmt.Errorf("%w: %v", ErrDurabilityUncertain, e)
	}
	return next, nil
}

// InstalledVersions includes pinned and historical versions even when they no
// longer appear among the newest ten upstream releases.
func (s *Store) InstalledVersions() ([]Installed, error) {
	return s.InstalledVersionsContext(context.Background())
}
func (s *Store) InstalledVersionsContext(ctx context.Context) ([]Installed, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	r, e := os.OpenRoot(s.dir)
	if e != nil {
		return nil, e
	}
	defer r.Close()
	entries, e := fs.ReadDir(r.FS(), "versions")
	if e != nil {
		return nil, e
	}
	vs := []Installed{}
	for _, d := range entries {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if strings.HasPrefix(d.Name(), ".stage-") {
			continue
		}
		var ref InstallRef
		for _, id := range []KernelID{FingerprintChromium, Camoucat} {
			if suffix, ok := strings.CutPrefix(d.Name(), string(id)+"-"); ok {
				ref = InstallRef{id, suffix}
				break
			}
		}
		if _, err := refName(ref); err != nil {
			vs = append(vs, Installed{Integrity: "unverified", Diagnostic: "unexpected entry in version store: " + d.Name()})
			continue
		}
		if !d.IsDir() {
			vs = append(vs, Installed{Ref: ref, Integrity: "corrupt", Diagnostic: "generation is not a directory"})
			continue
		}
		m, err := inspect(r, ref)
		if err != nil {
			m = Installed{Ref: ref}
		} else {
			err = verify(ctx, r, m)
		}
		if err == nil {
			m.Integrity = "verified"
		} else {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			m.Integrity = "corrupt"
			if errors.Is(err, os.ErrPermission) {
				m.Integrity = "unverified"
			}
			m.Diagnostic = err.Error()
		}
		vs = append(vs, m)
	}
	return vs, nil
}
