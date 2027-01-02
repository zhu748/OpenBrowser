package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/processes"
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
)

const appPreviewVersion = "0.1.0-wails-preview"

type ClientUpdateInfo struct {
	Current   string `json:"current"`
	Latest    string `json:"latest"`
	Available bool   `json:"available"`
	URL       string `json:"url,omitempty"`
	Note      string `json:"note"`
}

// CheckClientUpdate checks GitHub Releases metadata read-only with a short
// timeout. It never downloads or runs installers automatically.
func (a *App) CheckClientUpdate() ClientUpdateInfo {
	ctx, cancel := context.WithTimeout(a.ctx, 6*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.github.com/repos/zhu748/OpenBrowser/releases/latest", nil)
	if err != nil {
		return ClientUpdateInfo{Current: appPreviewVersion, Note: "Unable to create update request."}
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "OpenBrowser/"+appPreviewVersion)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return ClientUpdateInfo{Current: appPreviewVersion, Note: "Offline or GitHub unreachable; check manually."}
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		return ClientUpdateInfo{Current: appPreviewVersion, Latest: appPreviewVersion, Note: "No formal GitHub release published yet (migration preview branch)."}
	}
	if res.StatusCode != http.StatusOK {
		return ClientUpdateInfo{Current: appPreviewVersion, Note: "Release metadata unavailable right now."}
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, 128*1024))
	if err != nil {
		return ClientUpdateInfo{Current: appPreviewVersion, Note: "Failed to read release response."}
	}
	var rel struct {
		TagName string `json:"tag_name"`
		HTMLURL string `json:"html_url"`
	}
	if json.Unmarshal(raw, &rel) != nil || rel.TagName == "" {
		return ClientUpdateInfo{Current: appPreviewVersion, Note: "Unexpected release response format."}
	}
	avail := rel.TagName != appPreviewVersion && rel.TagName != "v"+appPreviewVersion
	note := "Up to date."
	if avail {
		note = "New release available: " + rel.TagName
	}
	return ClientUpdateInfo{Current: appPreviewVersion, Latest: rel.TagName, Available: avail, URL: rel.HTMLURL, Note: note}
}

type CacheClearResult struct {
	ProfileID    string `json:"profileId"`
	RemovedBytes int64  `json:"removedBytes"`
	RemovedDirs  int    `json:"removedDirs"`
}

// ClearPreviewProfileCache deletes only disposable browser cache directories
// inside a stopped profile's data directory. Cookies, History, Login Data,
// Local Storage, Preferences, and user.js are never touched.
func (a *App) ClearPreviewProfileCache(id string, expected uint64) (CacheClearResult, error) {
	s, err := a.profileStore()
	if err != nil {
		return CacheClearResult{}, err
	}
	a.profiles.operations.Lock()
	defer a.profiles.operations.Unlock()
	p, err := s.GetProfile(id)
	if err != nil {
		return CacheClearResult{}, err
	}
	if p.Revision != profiledb.Revision(expected) {
		return CacheClearResult{}, profiledb.ErrStale
	}
	a.processes.mu.Lock()
	mgr := a.processes.manager
	a.processes.mu.Unlock()
	if mgr != nil {
		for _, st := range mgr.List() {
			if st.ProfileID == id && (st.State == processes.Running || st.State == processes.Stopping) {
				return CacheClearResult{}, errors.New("stop profile before clearing cache")
			}
		}
	}
	dir := filepath.Join(s.DataRoot(), p.DataDirID)
	fi, err := os.Stat(dir)
	if err != nil || !fi.IsDir() {
		return CacheClearResult{ProfileID: id}, nil
	}
	candidates := []string{
		"Cache",
		filepath.Join("Default", "Cache"),
		filepath.Join("Default", "Code Cache"),
		filepath.Join("Default", "GPUCache"),
		filepath.Join("Default", "DawnCache"),
		filepath.Join("Default", "Service Worker", "CacheStorage"),
		"ShaderCache",
		"GrShaderCache",
		"cache2",
		"startupCache",
		"thumbnails",
	}
	var res CacheClearResult
	res.ProfileID = id
	for _, rel := range candidates {
		full := filepath.Join(dir, rel)
		info, serr := os.Lstat(full)
		if serr != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		var bytesCount int64
		_ = filepath.WalkDir(full, func(_ string, d os.DirEntry, werr error) error {
			if werr != nil || d.IsDir() {
				return nil
			}
			if fi, e := d.Info(); e == nil {
				bytesCount += fi.Size()
			}
			return nil
		})
		if rerr := os.RemoveAll(full); rerr == nil {
			res.RemovedBytes += bytesCount
			res.RemovedDirs++
		}
	}
	return res, nil
}
