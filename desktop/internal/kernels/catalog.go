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
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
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
	chromiumTag       = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$`)
	geckoTag          = regexp.MustCompile(`^v([0-9]+(?:\.[0-9]+){1,3})(-(?:alpha|beta|rc)\.[0-9]+)?$`)
	shaDigest         = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	safeChromiumAsset = regexp.MustCompile(`^ungoogled-chromium[-_]([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)-[0-9]+(?:\.[0-9]+)?([-_].+)$`)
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
	mu     sync.Mutex
	pages  map[string]cachedPage
}

func NewCatalog() *Catalog {
	return &Catalog{client: &http.Client{Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("unexpected catalog redirect") }}, pages: map[string]cachedPage{}}
}

const metadataLimit = 8 << 20

func (c *Catalog) page(ctx context.Context, path string) ([]release, error) {
	c.mu.Lock()
	cached, ok := c.pages[path]
	c.mu.Unlock()
	req, err := http.NewRequestWithContext(ctx, "GET", path, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "OpenBrowser-KernelCatalog")
	if ok && cached.etag != "" {
		req.Header.Set("If-None-Match", cached.etag)
	}
	res, err := c.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == 304 && ok && cached.etag != "" {
		return cached.data, nil
	}
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("GitHub releases: HTTP %d", res.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, metadataLimit+1))
	if err != nil {
		return nil, err
	}
	if len(b) > metadataLimit {
		return nil, errors.New("release metadata too large")
	}
	var page []release
	if err := json.Unmarshal(b, &page); err != nil {
		return nil, err
	}
	if page == nil || len(page) > 100 {
		return nil, errors.New("invalid release page")
	}
	if etag := res.Header.Get("ETag"); etag != "" {
		c.mu.Lock()
		c.pages[path] = cachedPage{etag, page}
		c.mu.Unlock()
	}
	return page, nil
}

// List returns at most ten downloadable versions for p, newest by publish
// time, regardless of where their tags occur in the API response. Installed
// versions are deliberately not represented by this remote-only catalogue.
func (c *Catalog) List(ctx context.Context, id KernelID, p Platform) ([]Version, error) {
	repo, err := repository(id)
	if err != nil {
		return nil, err
	}
	if p.OS == "" || p.Arch == "" {
		return nil, errors.New("missing target platform")
	}
	versions := make([]Version, 0)
	for n := 1; ; n++ {
		if n > 30 {
			return nil, errors.New("release pagination limit exceeded; catalog incomplete")
		}
		page, err := c.page(ctx, fmt.Sprintf("https://api.github.com/repos/%s/releases?per_page=100&page=%d", repo, n))
		if err != nil {
			return nil, err
		}
		for _, r := range page {
			if v, ok := selectVersion(id, repo, p, r); ok {
				versions = append(versions, v)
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
	top := make([]Version, 0, 10)
	seen := map[string]bool{}
	for _, v := range versions {
		if !seen[v.Tag] {
			top = append(top, v)
			seen[v.Tag] = true
		}
		if len(top) == 10 {
			break
		}
	}
	return top, nil
}
