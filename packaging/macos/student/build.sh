#!/bin/bash
set -euo pipefail
umask 022

recipe=$(cd "$(dirname "$0")" && pwd)
project=$(cd "$recipe/../../../native/dotnet/NetSchool.Student.Unix" && pwd)
usage() {
  echo "macOS: build.sh [1.2.3] [--arch arm64|x64] [--compare]" >&2
  exit 2
}
[[ $(uname -s) == Darwin ]] || usage
version=0.1.0
if [[ $# -gt 0 && $1 != --* ]]; then
  version=$1
  shift
fi
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage
arch=arm64
compare=false
while [[ $# -gt 0 ]]; do
  case $1 in
    --arch)
      [[ $# -ge 2 && ( $2 == arm64 || $2 == x64 ) ]] || usage
      arch=$2
      shift 2 ;;
    --compare) compare=true; shift ;;
    *) usage ;;
  esac
done
rid="osx-$arch"
mach=arm64
probe_python=$(command -v python3)
dest="$recipe/out/$version"
if [[ $arch == x64 ]]; then
  mach=x86_64
  probe_python=/usr/bin/python3
  dest="$recipe/out/x64/$version"
fi
# Kutubxonalarni aynan paket arxitekturasidagi Python yuklaydi (Apple Silicon’da x64 uchun Rosetta).
if ! /usr/bin/arch "-$mach" "$probe_python" -c 'import platform, sys; sys.exit(platform.machine() != sys.argv[1])' "$mach"; then
  echo "$mach rejimida ishlaydigan Python kerak." >&2
  exit 2
fi

mkdir -p "$recipe/out/work/nuget"
work=$(mktemp -d "$recipe/out/work/build.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
release="$work/release"
root="$work/root"
app="$root/NetSchool Student.app"
mkdir -p "$release/publish" "$app/Contents/MacOS" "$app/Contents/SharedSupport/dotnet"

# NuGet --locked-mode aynan so‘ralgan RIDlar to‘plamini talab qiladi (NU1004).
# Umumiy va tanlangan RID bo‘limlaridagi paketlar va kontent xeshlari asl holda olinadi.
python3 - "$recipe/packages.lock.json" "$rid" "$work/packages.lock.json" <<'PYTHON'
import json
import sys
from pathlib import Path
source, rid, output = sys.argv[1:]
lock = json.loads(Path(source).read_bytes())
targets = lock["dependencies"]
framework = "net10.0"
target = f"{framework}/{rid}"
lock["dependencies"] = {key: targets[key] for key in (framework, target)}
Path(output).write_text(json.dumps(lock), encoding="utf-8")
PYTHON

# Loyiha faqat o‘qiladi. Oraliq fayllar konteyner ichida, NuGet keshi retsept ichida qoladi.
sdk=mcr.microsoft.com/dotnet/sdk@sha256:75e4e163eab3277548a21815b44d3ac4aef3ecfd86150ab7543ba9074555dc2e
docker run --rm --platform linux/arm64 \
  -e DOTNET_CLI_TELEMETRY_OPTOUT=1 -e DOTNET_NOLOGO=1 -e DOTNET_GENERATE_ASPNET_CERTIFICATE=false \
  -e NUGET_PACKAGES=/cache -v "$recipe/out/work/nuget:/cache" -v "$work/packages.lock.json:/lock.json:ro" \
  -v "$project:/src:ro" -v "$release/publish:/publish" "$sdk" sh -ec '
    mkdir /tmp/student
    cd /tmp/student
    tar -C /src --exclude=bin --exclude=obj --exclude=checks -cf - . | tar -xf -
    cp /lock.json packages.lock.json
    dotnet publish NetSchool.Student.Unix.csproj -c Release -r "$2" --self-contained true \
      -p:AppHostDotNetSearch=AppLocal -p:RestoreLockedMode=true -p:Version="$1" -p:DebugType=None -p:DebugSymbols=false -o /publish
  ' sh "$version" "$rid"

cp "$recipe/Info.plist" "$app/Contents/Info.plist"
for field in CFBundleShortVersionString CFBundleVersion; do
  plutil -replace "$field" -string "$version" "$app/Contents/Info.plist"
done

# Apphost managed kirish faylining haqiqiy katalogidan hostfxr va hostpolicy'ni izlaydi.
runtime="$app/Contents/SharedSupport/dotnet"
exe=NetSchool.Student.Unix
for src in "$release/publish/"*; do
  name=${src##*/}
  case "$name" in
    *.dll|*.json) install -m 644 "$src" "$runtime/$name" ;;
    *)
      lipo "$src" -verify_arch "$mach"
      codesign --verify --strict --all-architectures "$src"
      if [[ $name == "$exe" ]]; then
        install -m 755 "$src" "$app/Contents/MacOS/$exe"
      else
        install -m 755 "$src" "$runtime/$name"
      fi
      ;;
  esac
done
ln -s "../SharedSupport/dotnet/$exe.dll" "$app/Contents/MacOS/$exe.dll"
codesign --force --sign - --timestamp=none "$app"
codesign --verify --deep --strict "$app"

pkg="$release/NetSchool-Student-$version-$rid.pkg"
pkgbuild --analyze --root "$root" "$work/components.plist"
plutil -replace 0.BundleIsRelocatable -bool false "$work/components.plist"
pkgbuild --root "$root" --component-plist "$work/components.plist" --ownership recommended \
  --install-location /Applications --identifier uz.netschool.pkg.student.native --version "$version" "$pkg"
mv "$app" "$release/"
if [[ $compare == true ]]; then
  python3 "$recipe/verify.py" "$release" --compare "$dest"
  exit 0
fi
python3 "$recipe/verify.py" "$release"
mkdir -p "$(dirname "$dest")"

# Bir xil fayl tizimidagi to‘liq kataloglar atomik almashadi. Eski to‘plam work ichida qoladi.
python3 - "$release" "$dest" <<'PYTHON'
import ctypes
import errno
import os
import sys
src, dst = map(os.fsencode, sys.argv[1:])
rename = ctypes.CDLL(None, use_errno=True).renamex_np
rename.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
if rename(src, dst, 4):  # Darwin RENAME_EXCL
    if ctypes.get_errno() != errno.EEXIST or rename(src, dst, 2):  # RENAME_SWAP
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), os.fsdecode(dst))
PYTHON
echo "$dest/NetSchool Student.app"
echo "$dest/${pkg##*/}"
