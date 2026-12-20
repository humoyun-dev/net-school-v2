#!/bin/bash
# Hostdan chaqiriladi. O‘rnatish, sinov profili va X11 faqat Docker ichida.
set -euo pipefail
if [[ $# -lt 5 ]]; then
  echo "Foydalanish: verify.sh arm64|amd64 ESKI_KATALOG ESKI_VERSIYA YANGI_KATALOG YANGI_VERSIYA [--offline] [--hub-status]" >&2
  exit 2
fi
arch=$1
previous=$(cd "$2" && pwd)
old=$3
current=$(cd "$4" && pwd)
new=$5
shift 5
offline=0
hub_check=
for option in "$@"; do
  case $option in
    --offline) offline=1 ;;
    --hub-status) hub_check=--hub-status ;;
    *) exit 2 ;;
  esac
done
case $arch in
  arm64) rid=linux-arm64; rpm_arch=aarch64 ;;
  amd64) rid=linux-x64; rpm_arch=x86_64 ;;
  *) exit 2 ;;
esac
recipe=$(cd "$(dirname "$0")" && pwd)
helper_src=$(cd "$recipe/../../../native/helper" && pwd)
mkdir -p "$recipe/work" "$recipe/.cache/gomod"
work=$(mktemp -d "$recipe/work/verify.XXXXXX")
stage=
trap 'rm -rf -- "$work" ${stage:+"$stage"}' EXIT
go_run=(docker run --rm -v "$work:/fixture" -e GOOS=linux -e GOARCH="$arch" -e CGO_ENABLED=0)
if (( offline )); then go_run+=(--network none --pull never -e GOPROXY=off); fi
if [[ -n ${B05_TEST_HELPER:-} ]]; then
  install -m 755 "$B05_TEST_HELPER" "$work/netschool-helper"
else
  "${go_run[@]}" -v "$helper_src:/src:ro" -w /src -v "$recipe/.cache/gomod:/go/pkg/mod" golang:1.26.12 \
    go build -mod=readonly -trimpath \
    -ldflags '-X github.com/humoyun-dev/net-school/native/helper/internal/version.Version=2026.12.21' \
    -o /fixture/netschool-helper ./cmd/netschool-helper
fi
if [[ -n $hub_check ]]; then
  "${go_run[@]}" -v "$recipe/hub-fixture.go:/src/hub-fixture.go:ro" golang:1.26.12 \
    go build -trimpath -o /fixture/hub-fixture /src/hub-fixture.go
fi
for format in deb rpm; do
  if [[ $format == deb ]]; then
    base=ubuntu:24.04
    file="netschool-student_${new}_${arch}.deb"
  else
    base=fedora:44
    file="netschool-student-${new}-1.${rpm_arch}.rpm"
  fi
  [[ -f "$current/$file" ]]
  cache="$current/offline-$format-$arch"
  run=(docker run --rm --init --platform "linux/$arch" -v "$recipe:/recipe:ro" -v "$current:/current:ro")
  if [[ ! -f "$cache/SHA256SUMS" ]]; then
    (( ! offline )) || { echo "Offline to‘plam topilmadi: $cache" >&2; exit 1; }
    stage=$(mktemp -d "$current/.offline-$format-$arch.XXXXXX")
    mkdir "$stage/ready"
    "${run[@]}" -v "$stage/ready:/offline" "$base" bash /recipe/offline.sh fetch "/current/$file"
    # Faqat tayyor to‘plamni joylashtirishda qulf olamiz. Parallel g‘olibning to‘plami saqlanadi.
    docker run --rm --network none --platform "linux/$arch" -v "$current:/sets" -w /sets \
      "$base" flock -x . bash -ec '
        [[ -s "$2/ready/SHA256SUMS" ]]
        if [[ -f "$1/SHA256SUMS" ]]; then exit 0; fi
        if [[ -d "$1" ]]; then mv -T -- "$1" "$2/incomplete"; fi
        mv -T -- "$2/ready" "$1"
      ' _ "${cache##*/}" "${stage##*/}"
    rm -rf -- "$stage"
    stage=
  fi
  image="netschool-student-$format-test:$arch"
  if (( offline )); then
    run+=(--pull never)
  else
    docker build --platform "linux/$arch" --target "$format-test" -t "$image" "$recipe"
  fi
  run+=(--network none -v "$cache:/offline:ro")
  # Avval GUI sinov vositalarisiz, ombordagi bazaviy obrazning o‘zida o‘rnatamiz.
  "${run[@]}" "$base" bash -ec 'bash /recipe/offline.sh install "$1"; bash /recipe/check-libs.sh' _ "/current/$file"
  "${run[@]}" -v "$previous:/previous:ro" -v "$work:/fixture:ro" \
    "$image" bash /recipe/check-install.sh "$format" "$rid" "$old" "$new" "$hub_check"
done
