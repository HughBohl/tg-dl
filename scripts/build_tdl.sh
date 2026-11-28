#!/usr/bin/env bash
# Build tdl từ đúng commit đã audit. Không dùng secret.
set -euo pipefail
: "${TDL_SHA:?}" "${TDL_VERSION:?}"
export GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0 GONOSUMDB='' GOPRIVATE=''
go version
src="$(mktemp -d)"
git -C "$src" init -q
git -C "$src" remote add origin https://github.com/iyear/tdl.git
git -C "$src" fetch -q --depth 1 origin "$TDL_SHA"
git -C "$src" checkout -q FETCH_HEAD
[[ "$(git -C "$src" rev-parse HEAD)" == "$TDL_SHA" ]] || { echo "::error::SHA không khớp"; exit 1; }
cd "$src"
go mod download
go mod verify
go build -trimpath -ldflags "-s -w -X github.com/iyear/tdl/pkg/consts.Version=${TDL_VERSION} -X github.com/iyear/tdl/pkg/consts.Commit=${TDL_SHA:0:7}" -o "$GITHUB_WORKSPACE/out/tdl" .
cd "$GITHUB_WORKSPACE"; rm -rf "$src"
sha256sum out/tdl
