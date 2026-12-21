#!/bin/sh
# DeviceHost'ni (tests/migration/DeviceHost) SDK konteynerida osx-arm64 self-contained qilib yig'adi.
# Ishlatilishi: build-device-host.sh <chiqish katalogi>
# Mac'da .NET SDK yo'q: yig'ish mcr.microsoft.com/dotnet/sdk:10.0.405 ichida. Paketlar birinchi marta tarmoq bilan
# tiklanadi (netschool-nuget keshi), publish esa tarmoqsiz.
set -eu
[ "$#" -eq 1 ] || { echo "ishlatilishi: build-device-host.sh <chiqish katalogi>" >&2; exit 64; }
root=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$1"
out=$(cd "$1" && pwd)
project=tests/migration/DeviceHost/DeviceHost.csproj

sdk() {
  net=$1
  shift
  docker run --rm --pull never --network "$net" -v "$root:/repo" -v "$out:/out" -v netschool-nuget:/root/.nuget/packages \
    -w /repo -e DOTNET_NOLOGO=1 -e DOTNET_CLI_TELEMETRY_OPTOUT=1 mcr.microsoft.com/dotnet/sdk:10.0.405 dotnet "$@"
}

sdk bridge restore "$project"
sdk none publish "$project" -c Release --no-restore -o /out
# Linux'da yig'ilgan macOS ikkilik fayliga ad-hoc imzo kerak bo'lishi mumkin (Killed: 9); imzo bo'lsa tegilmaydi.
if command -v codesign >/dev/null 2>&1 && ! codesign -v "$out/NetSchool.DeviceHost" 2>/dev/null; then
  codesign --force --sign - "$out/NetSchool.DeviceHost"
fi
