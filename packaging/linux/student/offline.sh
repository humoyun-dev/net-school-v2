#!/bin/bash
# Toza distributiv konteynerida mahalliy paket uchun tizim qaramliklarini tayyorlash/o‘rnatish.
set -euo pipefail
[[ $# == 2 && -f /.dockerenv && $(id -u) == 0 ]] || exit 2
action=$1
package=$(realpath "$2")
export DEBIAN_FRONTEND=noninteractive
case $package in
  *.deb) format=deb ;;
  *.rpm) format=rpm ;;
  *) exit 2 ;;
esac
case $action in
  fetch)
    [[ -d /offline && -z $(ls -A /offline) ]] || { echo "Bo‘sh /offline katalogi kerak." >&2; exit 2; }
    cache=$(mktemp -d)
    trap 'rm -rf "$cache"' EXIT
    if [[ $format == deb ]]; then
      apt-get update -qq
      apt-get -y --download-only --no-install-recommends -o "Dir::Cache::archives=$cache" install "$package"
    else
      dnf -y --setopt="cachedir=$cache" --setopt=install_weak_deps=False install --downloadonly "$package"
    fi
    find "$cache" -type f -name "*.$format" ! -name 'netschool-student*' -exec cp -t /offline/ -- '{}' +
    cd /offline
    sha256sum ./*."$format" > SHA256SUMS
    ;;
  install)
    cd /offline
    sha256sum --check --quiet SHA256SUMS
    if [[ $format == deb ]]; then
      sources=$(mktemp --suffix=.list)
      trap 'rm -f "$sources"' EXIT
      apt-get -y --no-install-recommends -o "Dir::Etc::sourcelist=$sources" \
        -o Dir::Etc::sourceparts=- install "$package" /offline/*.deb
    else
      dnf -y --disablerepo='*' --setopt=install_weak_deps=False install "$package" /offline/*.rpm
    fi
    ;;
  *) exit 2 ;;
esac
