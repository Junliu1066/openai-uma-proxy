package cmd

import (
	"errors"
	"testing"

	"github.com/router-for-me/CLIProxyAPI/v8/internal/auth/codex"
)

func TestUMAOAuthDiagnostic(t *testing.T) {
	sentinel := errors.New("secret-token-do-not-print")
	cases := []struct {
		err error
		want string
	}{
		{codex.NewAuthenticationError(codex.ErrCodeExchangeFailed, &codex.TokenExchangeHTTPError{Status: 403, Code: "unsupported_country_region_territory"}), "Codex OAuth: stage=token_exchange http=403 code=unsupported_country_region_territory"},
		{codex.NewAuthenticationError(codex.ErrCodeExchangeFailed, &codex.TokenExchangeHTTPError{Status: 400, Code: sentinel.Error()}), "Codex OAuth: stage=token_exchange http=400 code=unknown"},
		{codex.NewAuthenticationError(codex.ErrCodeExchangeFailed, sentinel), "Codex OAuth: stage=token_exchange code=request_or_response_failed"},
		{codex.NewAuthenticationError(codex.ErrInvalidState, sentinel), "Codex OAuth: stage=callback code=invalid_state"},
		{codex.NewAuthenticationError(codex.ErrCallbackTimeout, sentinel), "Codex OAuth: stage=callback code=callback_timeout"},
		{codex.NewAuthenticationError(codex.ErrPortInUse, sentinel), "Codex OAuth: stage=callback_listener code=port_in_use"},
		{codex.NewOAuthError("access_denied", sentinel.Error(), 400), "Codex OAuth: stage=callback code=access_denied"},
		{sentinel, "Codex OAuth: stage=login_or_persistence code=unclassified"},
	}
	for _, tc := range cases {
		if got := codexLoginDiagnostic(tc.err); got != tc.want {
			t.Errorf("expected %q, got %q", tc.want, got)
		}
	}
}
