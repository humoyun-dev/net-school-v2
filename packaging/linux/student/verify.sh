#!/bin/bash
# Hostdan chaqiriladi. O‘rnatish, sinov profili va X11 faqat Docker ichida.
set -euo pipefail
if [[ $# != 5 ]]; then
  echo "Foydalanish: verify.sh arm64|amd64 ESKI_KATALOG ESKI_VERSIYA YANGI_KATALOG YANGI_VERSIYA" >&2
  exit 2
fi
arch=$1
previous=$(cd "$2" && pwd)
old=$3
current=$(cd "$4" && pwd)
new=$5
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
docker run --rm -v "$helper_src:/src:ro" -w /src -v "$recipe/.cache/gomod:/go/pkg/mod" \
  -v "$work:/fixture" -e GOOS=linux -e GOARCH="$arch" -e CGO_ENABLED=0 golang:1.26.12 \
  go build -mod=readonly -trimpath \
  -ldflags '-X github.com/humoyun-dev/net-school/native/helper/internal/version.Version=2026.12.21' \
  -o /fixture/netschool-helper ./cmd/netschool-helper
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
  docker build --platform "linux/$arch" --target "$format-test" -t "$image" "$recipe"
  run+=(--network none -v "$cache:/offline:ro")
  # Avval GUI sinov vositalarisiz, ombordagi bazaviy obrazning o‘zida o‘rnatamiz.
  "${run[@]}" "$base" bash -ec 'bash /recipe/offline.sh install "$1"; bash /recipe/check-libs.sh' _ "/current/$file"
  "${run[@]}" -v "$previous:/previous:ro" -v "$work/netschool-helper:/fixture/netschool-helper:ro" \
    "$image" bash /recipe/check-install.sh "$format" "$rid" "$old" "$new"
done
