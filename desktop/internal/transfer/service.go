package transfer

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernelcfg"
	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"golang.org/x/crypto/scrypt"
	_ "modernc.org/sqlite"
)

const (
	PackageFormat = "openbrowser-profile-transfer"
	FormatVersion = 1
	MaxPkgBytes   = 16 * 1024 * 1024
)

var (
	ErrInvalid     = errors.New("invalid transfer package")
	ErrNotFound    = errors.New("transfer record not found")
	ErrPassphrase  = errors.New("passphrase required or incorrect")
	ErrIntegrity   = errors.New("transfer package SHA-256 mismatch")
	ErrUnsupported = errors.New("unsupported transfer package format")
)

type Payload struct {
	ProfileName   string             `json:"profileName"`
	Family        string             `json:"family"`
	Version       string             `json:"version"`
	KernelDigest  string             `json:"kernelDigest,omitempty"`
	Remark        string             `json:"remark,omitempty"`
	Tags          []string           `json:"tags,omitempty"`
	OpenBlankPage bool               `json:"openBlankPage,omitempty"`
	Fingerprint   *kernelcfg.Config  `json:"fingerprint,omitempty"`
	Cookies       []processes.Cookie `json:"cookies,omitempty"`
}

type Envelope struct {
	Format      string `json:"format"`
	Version     int    `json:"version"`
	CreatedAt   string `json:"createdAt"`
	Encrypted   bool   `json:"encrypted"`
	SHA256      string `json:"sha256"`
	Salt        string `json:"salt,omitempty"`
	Nonce       string `json:"nonce,omitempty"`
	Payload     string `json:"payload"` // base64 of plaintext JSON or AES-256-GCM ciphertext
}

type InspectResult struct {
	FileName      string `json:"fileName"`
	Format        string `json:"format"`
	Version       int    `json:"version"`
	CreatedAt     string `json:"createdAt"`
	Encrypted     bool   `json:"encrypted"`
	SHA256        string `json:"sha256"`
	SizeBytes     int64  `json:"sizeBytes"`
	ProfileName   string `json:"profileName,omitempty"`
	Family        string `json:"family,omitempty"`
	KernelVersion string `json:"kernelVersion,omitempty"`
	CookieCount   int    `json:"cookieCount,omitempty"`
}

type Job struct {
	ID          string `json:"id"`
	Direction   string `json:"direction"` // "export" | "import"
	ProfileID   string `json:"profileId,omitempty"`
	ProfileName string `json:"profileName"`
	FileName    string `json:"fileName"`
	Encrypted   bool   `json:"encrypted"`
	SHA256      string `json:"sha256"`
	SizeBytes   int64  `json:"sizeBytes"`
	Status      string `json:"status"` // "queued" | "running" | "completed" | "failed" | "cancelled"
	Error       string `json:"error,omitempty"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
	FinishedAt  string `json:"finishedAt,omitempty"`
}

type Store struct {
	mu     sync.Mutex
	dir    string
	pkgDir string
	db     *sql.DB
	closed bool
}

func newID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b[:])
}

func nowISO() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func Open(dir string) (*Store, error) {
	pkgDir := filepath.Join(dir, "packages")
	if err := os.MkdirAll(pkgDir, 0o700); err != nil {
		return nil, err
	}
	dbPath := filepath.Join(dir, "transfer.db")
	dsn := "file:" + filepath.ToSlash(dbPath) + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS transfer_jobs (
		id TEXT PRIMARY KEY,
		direction TEXT NOT NULL,
		profile_id TEXT NOT NULL DEFAULT '',
		profile_name TEXT NOT NULL,
		file_name TEXT NOT NULL,
		encrypted INTEGER NOT NULL DEFAULT 0,
		sha256 TEXT NOT NULL DEFAULT '',
		size_bytes INTEGER NOT NULL DEFAULT 0,
		status TEXT NOT NULL,
		error_msg TEXT NOT NULL DEFAULT '',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		finished_at TEXT NOT NULL DEFAULT ''
	)`); err != nil {
		_ = db.Close()
		return nil, err
	}
	return &Store{dir: dir, pkgDir: pkgDir, db: db}, nil
}

func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	return s.db.Close()
}

func (s *Store) PackageDir() string { return s.pkgDir }

func safeFileName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" || filepath.Base(name) != name || strings.ContainsAny(name, `/\`) || !strings.HasSuffix(strings.ToLower(name), ".obpkg") {
		return "", fmt.Errorf("%w: invalid package filename", ErrInvalid)
	}
	return name, nil
}

func deriveKey(passphrase string, salt []byte) ([]byte, error) {
	return scrypt.Key([]byte(passphrase), salt, 32768, 8, 1, 32)
}

func EncodePackage(payload Payload, passphrase string) ([]byte, string, bool, error) {
	plain, err := json.Marshal(payload)
	if err != nil {
		return nil, "", false, err
	}
	if len(plain) > MaxPkgBytes {
		return nil, "", false, fmt.Errorf("%w: payload exceeds limit", ErrInvalid)
	}
	sum := sha256.Sum256(plain)
	sumHex := hex.EncodeToString(sum[:])
	env := Envelope{
		Format:    PackageFormat,
		Version:   FormatVersion,
		CreatedAt: nowISO(),
		SHA256:    sumHex,
	}
	if passphrase != "" {
		salt := make([]byte, 16)
		if _, err := rand.Read(salt); err != nil {
			return nil, "", false, err
		}
		key, err := deriveKey(passphrase, salt)
		if err != nil {
			return nil, "", false, err
		}
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, "", false, err
		}
		gcm, err := cipher.NewGCM(block)
		if err != nil {
			return nil, "", false, err
		}
		nonce := make([]byte, gcm.NonceSize())
		if _, err := rand.Read(nonce); err != nil {
			return nil, "", false, err
		}
		sealed := gcm.Seal(nil, nonce, plain, nil)
		env.Encrypted = true
		env.Salt = base64.StdEncoding.EncodeToString(salt)
		env.Nonce = base64.StdEncoding.EncodeToString(nonce)
		env.Payload = base64.StdEncoding.EncodeToString(sealed)
	} else {
		env.Payload = base64.StdEncoding.EncodeToString(plain)
	}
	out, err := json.MarshalIndent(env, "", "  ")
	return out, sumHex, env.Encrypted, err
}

func DecodePackage(raw []byte, passphrase string) (Payload, Envelope, error) {
	if len(raw) == 0 || len(raw) > MaxPkgBytes {
		return Payload{}, Envelope{}, ErrInvalid
	}
	var env Envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return Payload{}, Envelope{}, ErrInvalid
	}
	if env.Format != PackageFormat || env.Version != FormatVersion {
		return Payload{}, Envelope{}, ErrUnsupported
	}
	data, err := base64.StdEncoding.DecodeString(env.Payload)
	if err != nil {
		return Payload{}, env, ErrInvalid
	}
	var plain []byte
	if env.Encrypted {
		if passphrase == "" {
			return Payload{}, env, ErrPassphrase
		}
		salt, err := base64.StdEncoding.DecodeString(env.Salt)
		if err != nil || len(salt) != 16 {
			return Payload{}, env, ErrInvalid
		}
		nonce, err := base64.StdEncoding.DecodeString(env.Nonce)
		if err != nil {
			return Payload{}, env, ErrInvalid
		}
		key, err := deriveKey(passphrase, salt)
		if err != nil {
			return Payload{}, env, err
		}
		block, err := aes.NewCipher(key)
		if err != nil {
			return Payload{}, env, err
		}
		gcm, err := cipher.NewGCM(block)
		if err != nil {
			return Payload{}, env, err
		}
		if len(nonce) != gcm.NonceSize() {
			return Payload{}, env, ErrInvalid
		}
		plain, err = gcm.Open(nil, nonce, data, nil)
		if err != nil {
			return Payload{}, env, ErrPassphrase
		}
	} else {
		plain = data
	}
	sum := sha256.Sum256(plain)
	if !strings.EqualFold(hex.EncodeToString(sum[:]), env.SHA256) {
		return Payload{}, env, ErrIntegrity
	}
	var payload Payload
	if err := json.Unmarshal(plain, &payload); err != nil {
		return Payload{}, env, ErrInvalid
	}
	if strings.TrimSpace(payload.ProfileName) == "" || (payload.Family != "chromium" && payload.Family != "firefox") {
		return Payload{}, env, ErrInvalid
	}
	return payload, env, nil
}

func sanitizeStem(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else if r == ' ' {
			b.WriteByte('-')
		}
		if b.Len() >= 32 {
			break
		}
	}
	if b.Len() == 0 {
		return "profile"
	}
	return b.String()
}

func (s *Store) WriteExport(profileID string, payload Payload, passphrase string) (Job, error) {
	id := newID()
	now := nowISO()
	fileName := fmt.Sprintf("%s-%s.obpkg", sanitizeStem(payload.ProfileName), id[:8])
	job := Job{
		ID:          id,
		Direction:   "export",
		ProfileID:   profileID,
		ProfileName: payload.ProfileName,
		FileName:    fileName,
		Status:      "running",
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	_ = s.SaveJob(job)
	raw, sumHex, enc, err := EncodePackage(payload, passphrase)
	if err != nil {
		job.Status = "failed"
		job.Error = err.Error()
		job.FinishedAt = nowISO()
		job.UpdatedAt = job.FinishedAt
		_ = s.SaveJob(job)
		return job, err
	}
	dest := filepath.Join(s.pkgDir, fileName)
	tmp := dest + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		job.Status = "failed"
		job.Error = err.Error()
		job.FinishedAt = nowISO()
		job.UpdatedAt = job.FinishedAt
		_ = s.SaveJob(job)
		return job, err
	}
	if err := os.Rename(tmp, dest); err != nil {
		_ = os.Remove(tmp)
		job.Status = "failed"
		job.Error = err.Error()
		job.FinishedAt = nowISO()
		job.UpdatedAt = job.FinishedAt
		_ = s.SaveJob(job)
		return job, err
	}
	job.Encrypted = enc
	job.SHA256 = sumHex
	job.SizeBytes = int64(len(raw))
	job.Status = "completed"
	job.FinishedAt = nowISO()
	job.UpdatedAt = job.FinishedAt
	_ = s.SaveJob(job)
	return job, nil
}

func (s *Store) ReadPackageFile(fileName string) ([]byte, string, error) {
	safe, err := safeFileName(fileName)
	if err != nil {
		return nil, "", err
	}
	full := filepath.Join(s.pkgDir, safe)
	fi, err := os.Stat(full)
	if err != nil {
		return nil, "", ErrNotFound
	}
	if fi.Size() > MaxPkgBytes {
		return nil, "", ErrInvalid
	}
	raw, err := os.ReadFile(full)
	if err != nil {
		return nil, "", err
	}
	return raw, safe, nil
}

func (s *Store) ListPackages() ([]InspectResult, error) {
	entries, err := os.ReadDir(s.pkgDir)
	if err != nil {
		return nil, err
	}
	out := []InspectResult{}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(strings.ToLower(e.Name()), ".obpkg") {
			continue
		}
		info, err := e.Info()
		if err != nil || info.Size() > MaxPkgBytes {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(s.pkgDir, e.Name()))
		if err != nil {
			continue
		}
		var env Envelope
		if err := json.Unmarshal(raw, &env); err != nil || env.Format != PackageFormat {
			continue
		}
		res := InspectResult{
			FileName:  e.Name(),
			Format:    env.Format,
			Version:   env.Version,
			CreatedAt: env.CreatedAt,
			Encrypted: env.Encrypted,
			SHA256:    env.SHA256,
			SizeBytes: info.Size(),
		}
		if !env.Encrypted {
			if p, _, derr := DecodePackage(raw, ""); derr == nil {
				res.ProfileName = p.ProfileName
				res.Family = p.Family
				res.KernelVersion = p.Version
				res.CookieCount = len(p.Cookies)
			}
		}
		out = append(out, res)
	}
	return out, nil
}

func (s *Store) SaveJob(j Job) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	enc := 0
	if j.Encrypted {
		enc = 1
	}
	_, err := s.db.Exec(
		`INSERT OR REPLACE INTO transfer_jobs (id,direction,profile_id,profile_name,file_name,encrypted,sha256,size_bytes,status,error_msg,created_at,updated_at,finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		j.ID, j.Direction, j.ProfileID, j.ProfileName, j.FileName, enc, j.SHA256, j.SizeBytes, j.Status, j.Error, j.CreatedAt, j.UpdatedAt, j.FinishedAt,
	)
	return err
}

func (s *Store) ListJobs() ([]Job, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.Query(`SELECT id,direction,profile_id,profile_name,file_name,encrypted,sha256,size_bytes,status,error_msg,created_at,updated_at,finished_at FROM transfer_jobs ORDER BY created_at DESC LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Job{}
	for rows.Next() {
		var j Job
		var enc int
		if err := rows.Scan(&j.ID, &j.Direction, &j.ProfileID, &j.ProfileName, &j.FileName, &enc, &j.SHA256, &j.SizeBytes, &j.Status, &j.Error, &j.CreatedAt, &j.UpdatedAt, &j.FinishedAt); err != nil {
			return nil, err
		}
		j.Encrypted = enc != 0
		out = append(out, j)
	}
	return out, rows.Err()
}

func (s *Store) DeleteJob(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.Exec(`DELETE FROM transfer_jobs WHERE id=?`, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) StoreUploadedPackage(fileName string, raw []byte) (string, error) {
	if len(raw) == 0 || len(raw) > MaxPkgBytes {
		return "", ErrInvalid
	}
	var env Envelope
	if err := json.Unmarshal(raw, &env); err != nil || env.Format != PackageFormat || env.Version != FormatVersion {
		return "", ErrUnsupported
	}
	base := sanitizeStem(strings.TrimSuffix(filepath.Base(fileName), ".obpkg"))
	name := fmt.Sprintf("%s-%s.obpkg", base, newID()[:8])
	dest := filepath.Join(s.pkgDir, name)
	tmp := dest + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, dest); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	return name, nil
}
