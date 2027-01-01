package main

import (
	"context"
	"encoding/json"
	"github.com/zhu748/OpenBrowser/desktop/internal/extensions"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestExtensionSelectionRequiresNativePickerAndExplicitCommit(t *testing.T) {
	root := t.TempDir()
	store, e := extensions.New(filepath.Join(root, "inventory"))
	if e != nil {
		t.Fatal(e)
	}
	a := NewApp(catalogFixture{})
	a.extensions.store = store
	defer a.shutdown(context.Background())
	source := filepath.Join(root, "selected-private-source")
	if e = os.Mkdir(source, 0700); e != nil {
		t.Fatal(e)
	}
	manifest := []byte(`{"manifest_version":3,"name":"Synthetic","version":"1.0","permissions":["storage"]}`)
	if e = os.WriteFile(filepath.Join(source, "manifest.json"), manifest, 0600); e != nil {
		t.Fatal(e)
	}
	if _, e = a.SelectPreviewExtension(source); e == nil {
		t.Fatal("renderer path accepted")
	}
	if _, e = a.SelectPreviewExtension("directory"); e == nil {
		t.Fatal("missing native chooser accepted")
	}
	a.setExtensionPicker(func(kind string) (string, error) {
		if kind != "directory" {
			t.Fatal(kind)
		}
		return source, nil
	})
	r, e := a.SelectPreviewExtension("directory")
	if e != nil || r.Token == "" || r.Extension == nil || r.Extension.Metadata.Name != "Synthetic" {
		t.Fatalf("%+v %v", r, e)
	}
	b, _ := json.Marshal(r)
	if strings.Contains(string(b), source) {
		t.Fatal("private source escaped DTO")
	}
	rows, e := a.ListPreviewExtensions()
	if e != nil || len(rows) != 0 {
		t.Fatalf("unconfirmed candidate published %+v %v", rows, e)
	}
	if _, e = a.CommitPreviewExtensionImport("wrong"); e == nil {
		t.Fatal("wrong token accepted")
	}
	v, e := a.CommitPreviewExtensionImport(r.Token)
	if e != nil || v.Extension.Metadata.Name != "Synthetic" || v.Duplicate {
		t.Fatalf("%+v %v", v, e)
	}
	if _, e = a.CommitPreviewExtensionImport(r.Token); e == nil {
		t.Fatal("token replay accepted")
	}
	rows, e = a.ListPreviewExtensions()
	if e != nil || len(rows) != 1 {
		t.Fatalf("%+v %v", rows, e)
	}
	after, e := os.ReadFile(filepath.Join(source, "manifest.json"))
	if e != nil || string(after) != string(manifest) {
		t.Fatal("source modified")
	}
}
