// Package kernels manages official upstream browser distributions. It never uses
// an arbitrary repository or a URL supplied by the frontend.
package kernels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

type KernelID string

const (
	FingerprintChromium KernelID = "fingerprint-chromium"
	Camoucat            KernelID = "camoucat"
)

type Platform struct {
	OS   string `json:"os"`
	Arch string `json:"arch"`
}

func HostPlatform() Platform { return Platform{runtime.GOOS, runtime.GOARCH} }

type Asset struct {
	ID     int64  `json:"id"`
	Name   string `json:"name"`
	URL    string `json:"url"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
	Format string `json:"format"`
}
type Version struct {
	publishedPrerelease bool
	publishedAsset      *Asset    // private copy: reject frontend-synthesized or mutated download handles
	Kernel              KernelID  `json:"kernel"`
	Tag                 string    `json:"tag"`
	PublishedAt         time.Time `json:"publishedAt"`
	Prerelease          bool      `json:"prerelease"`
	Asset               Asset     `json:"asset"`
}
type remoteAsset struct {
	ID     int64  `json:"id"`
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	URL    string `json:"browser_download_url"`
	Digest string `json:"digest"`
	State  string `json:"state"`
}
type release struct {
	Tag         string        `json:"tag_name"`
	PublishedAt time.Time     `json:"published_at"`
	Draft       bool          `json:"draft"`
	Prerelease  bool          `json:"prerelease"`
	Assets      []remoteAsset `json:"assets"`
}

var (
	// ErrCatalogRateLimited is code-owned; no remote response text crosses
	// the desktop boundary. The catalog never retries a rate-limited request.
	ErrCatalogRateLimited    = errors.New("official kernel release catalog rate limited; wait for the cooldown before refreshing manually")
	ErrCatalogReleaseChanged = errors.New("official kernel release changed during this catalog check; refresh before selecting a version")
	chromiumTag              = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$`)
	geckoTag                 = regexp.MustCompile(`^v([0-9]+(?:\.[0-9]+){1,3})(-(?:alpha|beta|rc)\.[0-9]+)?$`)
	shaDigest                = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	safeChromiumAsset        = regexp.MustCompile(`^ungoogled-chromium[-_]([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)-[0-9]+(?:\.[0-9]+)?([-_].+)$`)
)

func repository(id KernelID) (string, error) {
	switch id {
	case FingerprintChromium:
		return "adryfish/fingerprint-chromium", nil
	case Camoucat:
		return "daijro/camoucat", nil
	}
	return "", fmt.Errorf("unknown kernel %q", id)
}
func validTag(id KernelID, tag string) bool {
	if id == Camoucat {
		return geckoTag.MatchString(tag)
	}
	return id == FingerprintChromium && chromiumTag.MatchString(tag)
}
func expectedURL(repo, tag, name string) string {
	return "https://github.com/" + repo + "/releases/download/" + tag + "/" + name
}

// formatFor permits exact known portable build names, not source snapshots,
// setup programs, USB payloads or ambiguous architectures.
func formatFor(id KernelID, tag, name string, p Platform) string {
	if !validTag(id, tag) {
		return ""
	}
	if id == Camoucat {
		os := map[string]string{"darwin": "mac", "windows": "win", "linux": "lin"}[p.OS]
		arch := map[string]string{"amd64": "x86_64", "386": "i686", "arm64": "arm64"}[p.Arch]
		if os == "" || arch == "" {
			return ""
		}
		for _, stem := range []string{"camoucat-", "camoufox-"} {
			if name == stem+tag[1:]+"-"+os+"."+arch+".zip" {
				return "zip"
			}
		}
		return ""
	}
	m := safeChromiumAsset.FindStringSubmatch(name)
	if m == nil || m[1] != tag {
		return ""
	}
	switch {
	case p.OS == "windows" && p.Arch == "amd64" && m[2] == "_windows_x64.zip":
		return "zip"
	case p.OS == "linux" && p.Arch == "amd64" && m[2] == "-x86_64_linux.tar.xz":
		return "tar.xz"
	case p.OS == "linux" && p.Arch == "amd64" && m[2] == "-x86_64.AppImage":
		return "appimage"
	}
	return ""
}
func rankedFormat(f string) int {
	switch f {
	case "zip", "tar.xz":
		return 2
	case "appimage":
		return 1
	}
	return 0
}
func selectVersion(id KernelID, repo string, p Platform, r release) (Version, bool) {
	if r.Draft || r.PublishedAt.IsZero() || !validTag(id, r.Tag) {
		return Version{}, false
	}
	var best Asset
	ambiguous := false
	for _, a := range r.Assets {
		f := formatFor(id, r.Tag, a.Name, p)
		if f == "" || a.State != "uploaded" || a.ID <= 0 || a.Size <= 0 || a.Size > maxAssetBytes || !shaDigest.MatchString(a.Digest) || a.URL != expectedURL(repo, r.Tag, a.Name) {
			continue
		}
		if rankedFormat(f) > rankedFormat(best.Format) {
			best = Asset{a.ID, a.Name, a.URL, a.Size, strings.TrimPrefix(a.Digest, "sha256:"), f}
			ambiguous = false
		} else if rankedFormat(f) == rankedFormat(best.Format) {
			ambiguous = true
		}
	}
	if best.ID == 0 || ambiguous {
		return Version{}, false
	}
	return Version{Kernel: id, Tag: r.Tag, PublishedAt: r.PublishedAt, Prerelease: r.Prerelease || strings.Contains(r.Tag, "-"), Asset: best, publishedAsset: &best, publishedPrerelease: r.Prerelease || strings.Contains(r.Tag, "-")}, true
}

type cachedPage struct {
	etag string
	data []release
}

// Catalog can be shared by multiple Wails calls. Only previously validated
// metadata is reused, and only after a conditional request (304).
type Catalog struct {
	client *http.Client
	// token, when set, authenticates requests to api.github.com. GitHub
	// grants unauthenticated clients a small shared quota that hosted CI
	// runners routinely exhaust; an authenticated request has a far larger
	// one. The token only ever authorizes reading public release metadata.
	token func() string
	// Serialize requests to the same official GitHub API. Queued requests
	// recheck the shared cooldown after admission, and can be cancelled.
	gate          chan struct{}
	pages         map[string]cachedPage
	cooldownUntil time.Time
	now           func() time.Time
}

// githubTokenEnv lists the environment variables consulted for an optional
// GitHub API token, most specific first.
var githubTokenEnv = []string{"OPENBROWSER_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"}

// CatalogTokenFromEnv returns the first configured token or an empty string.
func CatalogTokenFromEnv() string {
	for _, k := range githubTokenEnv {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
	}
	return ""
}

// NewCatalog returns a catalog that authenticates to the GitHub API when a
// token is configured in the environment.
func NewCatalog() *Catalog {
	token := CatalogTokenFromEnv()
	return &Catalog{token: func() string { return token }, client: &http.Client{Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("unexpected catalog redirect") }}, gate: make(chan struct{}, 1), pages: map[string]cachedPage{}, now: time.Now}
}

const metadataLimit = 8 << 20

// Rate-limit guidance: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
// A bare 403 is not necessarily quota exhaustion. Only HTTP 429 itself or
// a future, unambiguous rate-limit signal accompanying 403 is actionable.
// Multiple conflicting header values are not usable evidence. No remote body
// content is interpreted as instructions or echoed to the application.
func singleHeader(h http.Header, name string) string {
	values := h.Values(name)
	if len(values) != 1 {
		return ""
	}
	return strings.TrimSpace(values[0])
}
func positiveDecimal(raw string) (int64, bool) {
	if raw == "" || strings.IndexFunc(raw, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
		return 0, false
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	return v, err == nil && v > 0
}
func catalogCooldown(status int, h http.Header, now time.Time) time.Time {
	if status != http.StatusTooManyRequests && status != http.StatusForbidden {
		return time.Time{}
	}
	var until time.Time
	if retry := singleHeader(h, "Retry-After"); retry != "" {
		if seconds, ok := positiveDecimal(retry); ok && seconds <= int64((1<<63-1)/time.Second) {
			until = now.Add(time.Duration(seconds) * time.Second)
		} else if date, err := http.ParseTime(retry); err == nil && date.After(now) {
			until = date
		}
	}
	if singleHeader(h, "X-RateLimit-Remaining") == "0" {
		if seconds, ok := positiveDecimal(singleHeader(h, "X-RateLimit-Reset")); ok {
			reset := time.Unix(seconds, 0)
			if reset.After(now) && reset.After(until) {
				until = reset
			}
		}
	}
	if until.IsZero() && status == http.StatusTooManyRequests {
		// GitHub advises at least one minute when no retry/reset is usable.
		until = now.Add(time.Minute)
	}
	return until
}

func (c *Catalog) page(ctx context.Context, path string) ([]release, error) {
	select {
	case c.gate <- struct{}{}:
		defer func() { <-c.gate }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if c.now().Before(c.cooldownUntil) {
		return nil, ErrCatalogRateLimited
	}
	cached, ok := c.pages[path]
	req, err := http.NewRequestWithContext(ctx, "GET", path, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "OpenBrowser-KernelCatalog")
	if c.token != nil && req.URL.Host == "api.github.com" {
		if t := strings.TrimSpace(c.token()); t != "" {
			req.Header.Set("Authorization", "Bearer "+t)
		}
	}
	if ok && cached.etag != "" {
		req.Header.Set("If-None-Match", cached.etag)
	}
	res, err := c.client.Do(req)
	if err != nil {
		return nil, catalogFailure("catalog_transport", err)
	}
	defer res.Body.Close()
	if res.StatusCode == 304 && ok && cached.etag != "" {
		return cached.data, nil
	}
	if res.StatusCode != 200 {
		if until := catalogCooldown(res.StatusCode, res.Header, c.now()); !until.IsZero() {
			if until.After(c.cooldownUntil) {
				c.cooldownUntil = until
			}
			return nil, ErrCatalogRateLimited
		}
		return nil, catalogFailure(catalogHTTPCode(res.StatusCode), fmt.Errorf("GitHub releases: HTTP %d", res.StatusCode))
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, metadataLimit+1))
	if err != nil {
		return nil, catalogFailure("catalog_metadata_read", err)
	}
	if len(b) > metadataLimit {
		return nil, catalogFailure("catalog_metadata_too_large", errors.New("release metadata too large"))
	}
	var page []release
	if err := json.Unmarshal(b, &page); err != nil {
		return nil, catalogFailure("catalog_metadata_json", err)
	}
	if page == nil || len(page) > 100 {
		return nil, catalogFailure("catalog_metadata_shape", errors.New("invalid release page"))
	}
	if etag := res.Header.Get("ETag"); etag != "" {
		c.pages[path] = cachedPage{etag, page}
	}
	return page, nil
}

// List returns at most ten downloadable versions for p, newest by publish
// time, regardless of where their tags occur in the API response. Installed
// versions are deliberately not represented by this remote-only catalogue.
func (c *Catalog) List(ctx context.Context, id KernelID, p Platform) ([]Version, error) {
	versions, _, err := c.ListWithObservation(ctx, id, p)
	return versions, err
}

// ListWithObservation applies the identical trusted List policy, while reporting
// bounded aggregate counts (no release rows, URLs, headers, or raw metadata).
// Counts are meaningful only on success. It does not make additional requests.
func (c *Catalog) ListWithObservation(ctx context.Context, id KernelID, p Platform) ([]Version, CatalogObservation, error) {
	var observed CatalogObservation
	repo, err := repository(id)
	if err != nil {
		return nil, CatalogObservation{}, err
	}
	if p.OS == "" || p.Arch == "" {
		return nil, CatalogObservation{}, errors.New("missing target platform")
	}
	versions := make([]Version, 0)
	// Page-number pagination is not a snapshot. For any recognized tag that
	// appears twice, its host-specific selection must agree: zero denotes
	// ineligible; otherwise this is the one-based index in versions.
	byTag := make(map[string]int)
	for n := 1; ; n++ {
		if n > 30 {
			return nil, CatalogObservation{}, catalogFailure("catalog_pagination_limit", errors.New("release pagination limit exceeded; catalog incomplete"))
		}
		page, err := c.page(ctx, fmt.Sprintf("https://api.github.com/repos/%s/releases?per_page=100&page=%d", repo, n))
		if err != nil {
			return nil, CatalogObservation{}, err
		}
		observed.Pages++
		observed.ReleaseRows += len(page)
		for _, r := range page {
			if !validTag(id, r.Tag) {
				continue
			}
			v, eligible := selectVersion(id, repo, p, r)
			if eligible {
				observed.EligibleRows++
			}
			if idx, exists := byTag[r.Tag]; exists {
				if (idx != 0) != eligible {
					return nil, CatalogObservation{}, ErrCatalogReleaseChanged
				}
				if eligible {
					first := versions[idx-1]
					if first.Asset != v.Asset || first.Prerelease != v.Prerelease || !first.PublishedAt.Equal(v.PublishedAt) {
						return nil, CatalogObservation{}, ErrCatalogReleaseChanged
					}
				}
				continue
			}
			if eligible {
				versions = append(versions, v)
				byTag[r.Tag] = len(versions)
			} else {
				byTag[r.Tag] = 0
			}
		}
		if len(page) < 100 {
			break
		}
	}
	sort.Slice(versions, func(i, j int) bool {
		if versions[i].PublishedAt.Equal(versions[j].PublishedAt) {
			return versions[i].Asset.ID > versions[j].Asset.ID
		}
		return versions[i].PublishedAt.After(versions[j].PublishedAt)
	})
	// A caller retaining ten results should not retain all historical rows.
	top := make([]Version, min(len(versions), 10))
	copy(top, versions)
	return top, observed, nil
}
