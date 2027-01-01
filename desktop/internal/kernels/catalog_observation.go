package kernels

import (
	"context"
	"errors"
)

// CatalogObservation is the aggregate of successfully decoded, bounded release pages,
// before top-ten selection. It is diagnostic-only and grants no install authority.
type CatalogObservation struct{ Pages, ReleaseRows, EligibleRows int }

type classifiedCatalogFailure struct {
	code  string
	cause error
}

func (e *classifiedCatalogFailure) Error() string   { return e.cause.Error() }
func (e *classifiedCatalogFailure) Unwrap() error   { return e.cause }
func catalogFailure(code string, cause error) error { return &classifiedCatalogFailure{code, cause} }
func catalogHTTPCode(status int) string {
	switch {
	case status == 401:
		return "catalog_http_unauthorized"
	case status == 403:
		return "catalog_http_forbidden"
	case status == 404:
		return "catalog_http_not_found"
	case status >= 400 && status < 500:
		return "catalog_http_client_error"
	case status >= 500 && status < 600:
		return "catalog_http_server_error"
	default:
		return "catalog_http_unexpected_status"
	}
}

// CatalogFailureCode is a closed, code-owned diagnostic label; never export
// err.Error(), raw response content, headers, URLs, or transport details.
// A rate-limit label requires the existing catalog cooldown evidence.
func CatalogFailureCode(err error) string {
	if err == nil {
		return ""
	}
	switch {
	case errors.Is(err, ErrCatalogReleaseChanged):
		return "catalog_release_changed"
	case errors.Is(err, ErrCatalogRateLimited):
		return "catalog_rate_limited"
	case errors.Is(err, context.Canceled):
		return "catalog_canceled"
	case errors.Is(err, context.DeadlineExceeded):
		return "catalog_deadline"
	}
	var f *classifiedCatalogFailure
	if errors.As(err, &f) {
		switch f.code {
		case "catalog_transport", "catalog_http_unauthorized", "catalog_http_forbidden", "catalog_http_not_found", "catalog_http_client_error", "catalog_http_server_error", "catalog_http_unexpected_status", "catalog_metadata_read", "catalog_metadata_too_large", "catalog_metadata_json", "catalog_metadata_shape", "catalog_pagination_limit":
			return f.code
		}
	}
	return "catalog_unclassified"
}
