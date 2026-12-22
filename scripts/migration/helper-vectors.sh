#!/bin/sh
# Go helper'dan .NET sinov vektorlari (tugma siyosati, lock ijarasi, komponent holati) va Go yozgan holat fayllari
# namunalari. Yangilash: sh scripts/migration/helper-vectors.sh
# Go o'rnatilmagan bo'lsa golang konteyneri ishlatiladi (GO_DOCKER_ARGS: masalan, tayyor modul keshi va --network none).
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd)
if command -v go >/dev/null 2>&1; then
  cd "$root/native/helper"
  NETSCHOOL_WRITE_VECTORS=1 go test -count=1 -run '^TestVectors$' ./internal/service/
else
  # shellcheck disable=SC2086
  docker run --rm -v "$root:/repo" -w /repo/native/helper -e NETSCHOOL_WRITE_VECTORS=1 -e GOFLAGS=-buildvcs=false \
    ${GO_DOCKER_ARGS:-} golang:1.26.12 go test -count=1 -mod=readonly -run '^TestVectors$' ./internal/service/
fi
