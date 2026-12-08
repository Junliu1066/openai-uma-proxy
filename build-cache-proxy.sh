#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
root=$PWD
cache="$root/.build"
archive="$cache/build-source.tar.gz"
printf '%s  %s\n' c18eb7b10d6237fe264c0e880a91c192eb81c2e540db4ca5a627ab661d350d41 "$archive" | shasum -a 256 -c
src=$(mktemp -d "$cache/cache-src.XXXXXXXX")
tar xzf "$archive" --strip-components 1 -C "$src"
cd "$src"
cp "$root/cache-upstream.patch" "$src/cache-upstream.patch"
git apply --whitespace=error "$src/cache-upstream.patch"
export GOCACHE="${GOCACHE:-$cache/go-cache}" GOMODCACHE="${GOMODCACHE:-$cache/go-mod}" GOPATH="${GOPATH:-$cache/go}" GOPROXY=off
go test -count=1 -run '^(TestSelectedWorkspace|TestLocalCacheFile|TestCodexExecutorCacheHelper_.*)$' ./internal/runtime/executor/helps ./internal/runtime/executor
go build -trimpath -ldflags="-s -w -X main.Version=8.1.16 -X main.Commit=925a45fef" -o "$src/cache-proxy" ./cmd/server
chmod 700 "$src/cache-proxy"
shasum -a 256 "$src/cache-proxy" | awk '{print $1}' > "$src/cache-proxy.sha256"
# Bind the binary to the exact patch applied above, including during concurrent builds.
patch_digest=$(shasum -a 256 cache-upstream.patch)
printf '%s %s\n' "$(<cache-proxy.sha256)" "${patch_digest%% *}" > cache-proxy.inputs
mv "$src/cache-proxy" "$cache/cache-proxy"
mv "$src/cache-proxy.sha256" "$cache/cache-proxy.sha256"
mv "$src/cache-proxy.inputs" "$cache/cache-proxy.inputs"
