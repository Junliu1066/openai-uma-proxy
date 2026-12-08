package cmd

import (
	"github.com/router-for-me/CLIProxyAPI/v8/internal/auth/codex"

	"context"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestUMACallbackRedirectsToSuccess(t *testing.T) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	s := codex.NewBoundOAuthServer(port, "current")
	if err = s.Start(); err != nil {
		t.Fatal(err)
	}
	defer s.Stop(context.Background())
	c := &http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	get := func(q string) (int, string) {
		r, e := c.Get("http://" + addr + "/auth/callback?" + q)
		if e != nil {
			t.Fatal(e)
		}
		defer r.Body.Close()
		b, e := io.ReadAll(r.Body)
		if e != nil {
			t.Fatal(e)
		}
		if r.Header.Get("Cache-Control") != "no-store" || strings.Contains(string(b), "secret-value") {
			t.Fatal("cache or credential disclosure")
		}
		return r.StatusCode, r.Header.Get("Location")
	}
	for _, q := range []string{"code=secret-value&state=old", "state=current", "state=current&state=old&code=x"} {
		if status, location := get(q); status != http.StatusBadRequest || location != "" {
			t.Fatal(status)
		}
	}
	status, location := get("state=current&code=secret-value")
	if status != http.StatusFound || location != "/success" {
		t.Fatal("expected redirect to /success")
	}
	result, err := s.WaitForCallback(3 * time.Second)
	if err != nil || result == nil || result.Code != "secret-value" || result.State != "current" {
		t.Fatal("wrong callback delivered")
	}
	page, err := c.Get("http://" + addr + location)
	if err != nil {
		t.Fatal(err)
	}
	defer page.Body.Close()
	if page.StatusCode != http.StatusOK {
		t.Fatalf("success page returned %d", page.StatusCode)
	}
}
