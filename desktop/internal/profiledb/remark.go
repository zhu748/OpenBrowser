package profiledb

import (
	"errors"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const maxRemarkRunes = 500

// These intentionally conservative syntax checks reject common URL, path,
// address, login and credential forms, including some ambiguous display text.
// They do not identify every sensitive string or prove an accepted value is
// non-sensitive. The user must enter non-sensitive local display notes only.
var remarkSyntax = []*regexp.Regexp{
	regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9_])(?:https?|ftp|sftp|file|mailto|wss?|ssh|data|javascript|about|chrome)[:：]`),
	regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9_])[A-Za-z]:[^\p{Zs}\t\n:]`),
	regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9_.-])(?:[A-Za-z0-9-]+\.)+(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]+)(?:$|[^A-Za-z0-9_-])`),
	regexp.MustCompile(`(?:^|[^0-9.])(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?:$|[^0-9.])`),
	regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9_])(?:pass(?:word|wd|phrase)?|pwd|pin|otp|2fa|totp|(?:access[ _-]*|refresh[ _-]*)?token|(?:api|private)[ _-]*key|(?:client[ _-]*)?secret|authorization|auth|user(?:name)?|login|e-?mail|cookie|session(?:[ _-]*id)?|credentials?|账号|帐号|用户名|账户|登录|密码|口令|令牌|密钥|秘钥|验证码|凭据|会话|пароль|логин|токен|секрет|ключ|куки|сессия|учётные данные|учетные данные)["']?[\p{Zs}\t\n]*[:=：＝]`),
	regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9_])bearer[\p{Zs}\t]+[A-Za-z0-9_.+-]{1,}`),
	regexp.MustCompile(`(?i)-----BEGIN[ \t]+[A-Za-z0-9 ]*KEY-----`),
}

// validRemark is shared by snapshot validation and explicit mutation. Treat
// text literally (no trimming or normalization), including the empty string
// used to clear a note. Its size is bounded in bytes before Unicode checks.
func validRemark(remark string) bool {
	if remark == "" {
		return true // old snapshots and explicit clears need no syntax scan
	}
	if len(remark) > maxRemarkRunes*utf8.UTFMax || !utf8.ValidString(remark) ||
		utf8.RuneCountInString(remark) > maxRemarkRunes || strings.ContainsAny(remark, "@/\\＠／＼") {
		return false
	}
	for _, r := range remark {
		if r == '\n' || r == '\t' {
			continue
		}
		if unicode.Is(unicode.Cc, r) || unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Cs, r) {
			return false
		}
	}
	for _, syntax := range remarkSyntax {
		if syntax.MatchString(remark) {
			return false
		}
	}
	return true
}

// SetProfileRemark changes only one local display note and revision. An exact
// expected revision is required even for a no-op. It does not change the
// stored browser pin, data directory, favorite, or other records.
//
// ErrDurabilityUncertain may accompany a confirmed visible new record.
// ErrPublicationUnconfirmed and any pre-publication failure return no record
// receipt; the caller must reconcile before attempting another mutation.
func (s *Store) SetProfileRemark(id string, expected Revision, remark string) (Profile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.checkState(); e != nil {
		return Profile{}, e
	}
	p, ok := s.state.Profiles[id]
	if !ok {
		return Profile{}, ErrNotFound
	}
	if p.Revision != expected {
		return Profile{}, ErrStale
	}
	if p.Archived {
		return Profile{}, ErrProfileArchived
	}
	if !validRemark(remark) {
		return Profile{}, ErrInvalid
	}
	if p.Remark == remark {
		return p, nil
	}
	if e := checkRevision(p.Revision, expected); e != nil {
		return Profile{}, e
	}
	p.Remark = remark
	p.Revision++
	next := s.state.copy()
	next.Profiles[id] = p
	if e := s.commit(next, nil); e != nil && !errors.Is(e, ErrDurabilityUncertain) {
		return Profile{}, e
	} else {
		return p, e
	}
}
