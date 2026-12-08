#!/bin/bash
set -euo pipefail
umask 077
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
cache="$root/.build"
archive="$cache/build-source.tar.gz"
commit=925a45feffcf925e6dc92bbea1c25421d8a07074
mkdir -p "$cache"
if [[ ! -f "$archive" ]]; then
  curl -qfsSL --connect-timeout 10 --max-time 180 "https://codeload.github.com/router-for-me/CLIProxyAPI/tar.gz/$commit" -o "$archive"
fi
printf '%s  %s\n' c18eb7b10d6237fe264c0e880a91c192eb81c2e540db4ca5a627ab661d350d41 "$archive" | /usr/bin/shasum -a 256 -c
src=$(mktemp -d "$cache/src.XXXXXXXX")
/usr/bin/tar -xzf "$archive" --strip-components 1 -C "$src"
cd -- "$src"
git apply --check "$root/oauth-diagnostics.patch"
git apply "$root/oauth-diagnostics.patch"
cp "$root/oauth-diagnostics_test.go" internal/cmd/uma_oauth_diagnostics_test.go
cp "$root/oauth-callback_test.go" internal/cmd/uma_callback_test.go
export GOCACHE="$cache/go-cache" GOMODCACHE="$cache/go-mod" GOPATH="$cache/go"
go test ./internal/cmd -run '^TestUMA(OAuthDiagnostic|CallbackRedirectsToSuccess)$' -count=1 -v
if [[ ${1:-} != test ]]; then
  go build -trimpath -o "$src/cli-proxy-api-diagnostics" ./cmd/server
  cp "$src/cli-proxy-api-diagnostics" "$cache/cli-proxy-api-diagnostics"
  /usr/bin/shasum -a 256 "$cache/cli-proxy-api-diagnostics" | awk '{print $1}' > "$cache/diagnostics.sha256"
fi
