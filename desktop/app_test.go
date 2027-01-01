package main

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/zhu748/OpenBrowser/desktop/internal/kernels"
)

type testCatalog struct {
	id       kernels.KernelID
	platform kernels.Platform
	err      error
}

func (s *testCatalog) List(ctx context.Context, id kernels.KernelID, p kernels.Platform) ([]kernels.Version, error) {
	s.id, s.platform = id, p
	if _, ok := ctx.Deadline(); !ok {
		return nil, errors.New("missing deadline")
	}
	return []kernels.Version{{Kernel: id, Tag: "fixture"}}, s.err
}
func TestListKernelVersionsUsesHostAndRedactsError(t *testing.T) {
	expected := errors.New("catalog unavailable: /private/sentinel/user-config")
	s := &testCatalog{err: expected}
	a := NewApp(s)
	_, err := a.ListKernelVersions(string(kernels.Camoucat))
	if !errors.Is(err, errKernelCatalogUnavailable) || errors.Is(err, expected) {
		t.Fatalf("error = %v", err)
	}
	if s.id != kernels.Camoucat || !reflect.DeepEqual(s.platform, kernels.HostPlatform()) {
		t.Fatalf("request = %v %v", s.id, s.platform)
	}
}

type cancellationCatalog struct{ entered chan struct{} }

func (s cancellationCatalog) List(ctx context.Context, _ kernels.KernelID, _ kernels.Platform) ([]kernels.Version, error) {
	close(s.entered)
	<-ctx.Done()
	return nil, ctx.Err()
}
func TestAppShutdownCancelsCatalogRequest(t *testing.T) {
	s := cancellationCatalog{entered: make(chan struct{})}
	a := NewApp(s)
	done := make(chan error, 1)
	go func() { _, err := a.ListKernelVersions(string(kernels.Camoucat)); done <- err }()
	<-s.entered
	a.shutdown(context.Background())
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("want cancellation, got %v", err)
	}
}
