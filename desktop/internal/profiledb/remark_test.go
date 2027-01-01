package profiledb

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestRemarkValidation(t *testing.T) {
	for _, v := range []string{
		"", " ", "  本地展示备注\n\t第二行  ", "Обычная заметка", "Project: test", "Local note — 😀",
		"Credentials are not stored", "Вход не требуется",
	} {
		if !validRemark(v) {
			t.Errorf("valid display remark rejected: %q", v)
		}
	}
	for _, v := range []string{strings.Repeat("界", 500), strings.Repeat("😀", 500), "plain\u2028paragraph\u2029text"} {
		if !validRemark(v) {
			t.Error("valid maximum Unicode display text rejected")
		}
	}
	for _, v := range []string{
		strings.Repeat("x", 501), strings.Repeat("😀", 501), string([]byte{0xff}), string([]byte{0xed, 0xa0, 0x80}),
		"x\r", "x\x00", "x\x7f", "x\u0085", "x\u200b", "x\u202e", "x\u2066", "\ufeffnote",
		"name@example.test", "name＠example", "https://example.test", "HTTP:example", "MAILTO:value", "javascript:alert",
		"www.example", "example.test", "xn--example.xn--test", "127.0.0.1", "some/file", "some／file", "some\\file", "some＼file",
		"C:relative", "D:\\private", "Password = illustrative", "user: illustrative", "api-key: illustrative",
		"\"SESSION_ID\" : illustrative", "refresh token = illustrative", "secret\u00a0= illustrative", "账号：示例",
		"密钥＝示例", "ПАРОЛЬ: пример", "УЧЁТНЫЕ ДАННЫЕ = пример", "Bearer illustrative",
		"-----BEGIN PRIVATE KEY-----",
	} {
		if validRemark(v) {
			t.Errorf("invalid display remark accepted: %q", v)
		}
	}
}

func TestRemarkLegacyPreviewDefaultAndNoOp(t *testing.T) {
	s, root := fresh(t)
	p, e := s.CreateProfile(simple())
	if e != nil || p.Remark != "" {
		t.Fatal("new default not empty", e)
	}
	state := filepath.Join(root, stateName)
	prior := content(t, state)
	if bytes.Contains(prior, []byte(`"remark"`)) {
		t.Fatal("empty remark changed prior schema-2 shape")
	}
	s.Close()
	again, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer again.Close()
	if got, e := again.GetProfile(p.ID); e != nil || got != p {
		t.Fatal("prior snapshot unreadable", e)
	}
	if got, e := again.SetProfileRemark(p.ID, p.Revision, ""); e != nil || got != p || !bytes.Equal(prior, content(t, state)) {
		t.Fatal("exact empty no-op changed snapshot", e)
	}
	if got, e := again.SetProfileRemark(p.ID, p.Revision+1, ""); !errors.Is(e, ErrStale) || got != (Profile{}) {
		t.Fatal("stale no-op accepted", e)
	}
	if got, e := again.SetProfileRemark(p.ID, p.Revision, "https://example.test"); !errors.Is(e, ErrInvalid) || got != (Profile{}) || !bytes.Equal(prior, content(t, state)) {
		t.Fatal("invalid draft mutated store", e)
	}
	note := "  本地备注\n\t😀  "
	want := p
	want.Remark, want.Revision = note, p.Revision+1
	if got, e := again.SetProfileRemark(p.ID, p.Revision, note); e != nil || got != want {
		t.Fatal("literal note not committed", e)
	}
	encoded := content(t, state)
	marshaledNote, e := json.Marshal(note)
	if e != nil || !bytes.Contains(encoded, append([]byte(`"remark":`), marshaledNote...)) {
		t.Fatal("remark not persisted literally", e)
	}
	for _, invalid := range []string{`17`, `["text"]`, `"https://example.test"`, `"\u202e"`} {
		if _, e := decodeState(bytes.Replace(encoded, marshaledNote, []byte(invalid), 1)); !errors.Is(e, ErrCorrupt) {
			t.Fatal("invalid persisted remark accepted", e)
		}
	}
	again.Close()
	reopened, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.Close()
	if got, e := reopened.GetProfile(p.ID); e != nil || got != want {
		t.Fatal("remark not retained after reopen", e)
	}
	if got, e := reopened.SetProfileRemark(p.ID, want.Revision, note); e != nil || got != want || !bytes.Equal(encoded, content(t, state)) {
		t.Fatal("same note rewrote state", e)
	}
	cleared := want
	cleared.Revision++
	cleared.Remark = ""
	if got, e := reopened.SetProfileRemark(p.ID, want.Revision, ""); e != nil || got != cleared || bytes.Contains(content(t, state), []byte(`"remark"`)) {
		t.Fatal("explicit clear not persisted as omission", e)
	}
}

func TestRemarkOnlyOneRecordAndConcurrentRevisions(t *testing.T) {
	s, root := fresh(t)
	g, e := s.CreateGroup("Local group")
	if e != nil {
		t.Fatal(e)
	}
	d := simple()
	d.GroupID = g.ID
	p, e := s.CreateProfile(d)
	if e != nil {
		t.Fatal(e)
	}
	p, e = s.SetProfileFavorite(p.ID, p.Revision, true)
	if e != nil {
		t.Fatal(e)
	}
	other, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	dir, e := s.PrepareDataDir(p.ID, p.Revision)
	if e != nil {
		t.Fatal(e)
	}
	marker(t, dir, "original synthetic data")
	prior := content(t, filepath.Join(root, stateName))
	type result struct {
		p Profile
		e error
	}
	out := make(chan result, 3)
	var wg sync.WaitGroup
	for _, note := range []string{"first local note", "second local note"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			v, e := s.SetProfileRemark(p.ID, p.Revision, note)
			out <- result{v, e}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		v, e := s.SetProfileFavorite(p.ID, p.Revision, false)
		out <- result{v, e}
	}()
	wg.Wait()
	close(out)
	ok, stale := 0, 0
	var next Profile
	for r := range out {
		switch {
		case r.e == nil:
			ok++
			next = r.p
			if next.Revision != p.Revision+1 || next.ID != p.ID || next.DataDirID != p.DataDirID || next.ProfileDraft != p.ProfileDraft {
				t.Fatal("display change affected browser generation")
			}
			if !next.Favorite && next.Remark != "" || next.Favorite && next.Remark == "" {
				t.Fatal("concurrent display edits combined despite stale revisions")
			}
		case errors.Is(r.e, ErrStale) && r.p == (Profile{}):
			stale++
		default:
			t.Fatal("unexpected concurrent edit result", r.e)
		}
	}
	if ok != 1 || stale != 2 {
		t.Fatal("exact revision contention not serialized", ok, stale)
	}
	if got, e := s.GetProfile(p.ID); e != nil || got != next {
		t.Fatal("successful receipt not authoritative", e)
	}
	if got, e := s.GetProfile(other.ID); e != nil || got != other {
		t.Fatal("unrelated profile changed", e)
	}
	if got, e := s.GetGroup(g.ID); e != nil || got != g {
		t.Fatal("group changed", e)
	}
	if len(s.state.RetiredDataDirs) != 0 {
		t.Fatal("display edit retired data directory")
	}
	if got, e := s.PrepareDataDir(next.ID, next.Revision); e != nil || got != dir || string(content(t, filepath.Join(dir, fixtureName))) != "original synthetic data" {
		t.Fatal("browser data changed", e)
	}
	if bytes.Equal(prior, content(t, filepath.Join(root, stateName))) {
		t.Fatal("successful display edit not persisted")
	}
}

func TestRemarkPreservedAcrossFavoriteRenameAndCOW(t *testing.T) {
	s, _, p, pending := prepared(t)
	noted, e := s.SetProfileRemark(p.ID, p.Revision, "  测试备注\n\tlocal  ")
	if e != nil {
		t.Fatal(e)
	}
	if got, e := s.CommitGeneration(pending, verifyMarker("copied backup")); !errors.Is(e, ErrStale) || got != (Profile{}) {
		t.Fatal("stale COW candidate activated after remark", e)
	}
	if got, e := s.GetProfile(p.ID); e != nil || got != noted || got.DataDirID != p.DataDirID || got.ProfileDraft.Pin() != p.ProfileDraft.Pin() {
		t.Fatal("remark switched pin or data directory", e)
	}
	star, e := s.SetProfileFavorite(noted.ID, noted.Revision, true)
	if e != nil || star.Remark != noted.Remark || !star.Favorite {
		t.Fatal("favorite edit lost note", e)
	}
	draft := star.ProfileDraft
	draft.Name = "Renamed display profile"
	renamed, e := s.UpdateProfile(star.ID, star.Revision, draft)
	if e != nil || renamed.Remark != noted.Remark || !renamed.Favorite {
		t.Fatal("rename lost display metadata", e)
	}
	c, e := s.PrepareGeneration(renamed.ID, renamed.Revision, bumped(renamed))
	if e != nil {
		t.Fatal(e)
	}
	marker(t, c.Directory(), "note COW data")
	moved, e := s.CommitGeneration(c, verifyMarker("note COW data"))
	if e != nil || moved.Remark != noted.Remark || !moved.Favorite || moved.DataDirID == renamed.DataDirID || moved.Revision != renamed.Revision+1 {
		t.Fatal("COW lost note or favorite", e)
	}
	rollback, e := s.PrepareGeneration(moved.ID, moved.Revision, p.ProfileDraft.Pin())
	if e != nil {
		t.Fatal(e)
	}
	marker(t, rollback.Directory(), "note rollback data")
	restored, e := s.CommitGeneration(rollback, verifyMarker("note rollback data"))
	if e != nil || restored.Remark != noted.Remark || !restored.Favorite || restored.ProfileDraft.Pin() != p.ProfileDraft.Pin() ||
		restored.DataDirID == p.DataDirID || restored.DataDirID == moved.DataDirID || restored.Revision != moved.Revision+1 {
		t.Fatal("rollback lost display metadata or reused directory", e)
	}
	if string(content(t, filepath.Join(c.SourceDirectory(), fixtureName))) != "original" {
		t.Fatal("original browser payload changed")
	}
}

func TestRemarkPublicationReceiptSemantics(t *testing.T) {
	const note = "local note"
	t.Run("prepublication failure", func(t *testing.T) {
		s, root := fresh(t)
		p, e := s.CreateProfile(simple())
		if e != nil {
			t.Fatal(e)
		}
		before := content(t, filepath.Join(root, stateName))
		s.beforePublish = func(*Store, string) error { return errors.New("synthetic failure") }
		got, e := s.SetProfileRemark(p.ID, p.Revision, note)
		if e == nil || errors.Is(e, ErrDurabilityUncertain) || got != (Profile{}) || !bytes.Equal(before, content(t, filepath.Join(root, stateName))) {
			t.Fatal("prepublication failure returned false receipt", e)
		}
		if got, e := s.GetProfile(p.ID); e != nil || got != p {
			t.Fatal("prepublication failure changed store", e)
		}
	})
	t.Run("visible publication durability uncertain", func(t *testing.T) {
		s, root := fresh(t)
		p, e := s.CreateProfile(simple())
		if e != nil {
			t.Fatal(e)
		}
		s.syncDirectory = func(*os.Root, string) error { return errors.New("synthetic flush failure") }
		got, e := s.SetProfileRemark(p.ID, p.Revision, note)
		want := p
		want.Remark, want.Revision = note, p.Revision+1
		if !errors.Is(e, ErrDurabilityUncertain) || got != want {
			t.Fatal("confirmed publication withheld receipt", e)
		}
		if got, e := s.GetProfile(p.ID); e != nil || got != want {
			t.Fatal("receipt not authoritative", e)
		}
		s.Close()
		again, e := Open(root)
		if e != nil {
			t.Fatal(e)
		}
		defer again.Close()
		if got, e := again.GetProfile(p.ID); e != nil || got != want {
			t.Fatal("published note not retained", e)
		}
	})
	t.Run("publication unconfirmed no receipt", func(t *testing.T) {
		s, root := fresh(t)
		p, e := s.CreateProfile(simple())
		if e != nil {
			t.Fatal(e)
		}
		s.syncDirectory = func(*os.Root, string) error { s.invalid = true; return errors.New("identity invalidated") }
		if got, e := s.SetProfileRemark(p.ID, p.Revision, note); !errors.Is(e, ErrPublicationUnconfirmed) || errors.Is(e, ErrDurabilityUncertain) || got != (Profile{}) {
			t.Fatal("unconfirmed publication returned false receipt", e)
		}
		if _, e := s.GetProfile(p.ID); e == nil {
			t.Fatal("invalid store kept serving metadata")
		}
		s.Close()
		again, e := Open(root)
		if e != nil {
			t.Fatal(e)
		}
		defer again.Close()
		want := p
		want.Remark, want.Revision = note, p.Revision+1
		if got, e := again.GetProfile(p.ID); e != nil || got != want {
			t.Fatal("reconcile failed", e)
		}
	})
}

func TestRemarkNoOpAtRevisionCeiling(t *testing.T) {
	s, root := fresh(t)
	p, e := s.CreateProfile(simple())
	if e != nil {
		t.Fatal(e)
	}
	s.Close()
	state := filepath.Join(root, stateName)
	var old snapshot
	if e = json.Unmarshal(content(t, state), &old); e != nil {
		t.Fatal(e)
	}
	p.Revision = maxRevisions
	p.Remark = "local note"
	old.Profiles[p.ID] = p
	b, e := json.Marshal(old)
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(state, b, 0600); e != nil {
		t.Fatal(e)
	}
	again, e := Open(root)
	if e != nil {
		t.Fatal(e)
	}
	defer again.Close()
	if got, e := again.SetProfileRemark(p.ID, p.Revision, p.Remark); e != nil || got != p || !bytes.Equal(b, content(t, state)) {
		t.Fatal("exact no-op at ceiling changed bytes", e)
	}
	if got, e := again.SetProfileRemark(p.ID, p.Revision, ""); !errors.Is(e, ErrCapacity) || got != (Profile{}) {
		t.Fatal("revision overflow accepted", e)
	}
}
