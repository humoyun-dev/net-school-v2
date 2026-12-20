#!/bin/sh
# Faqat bir martalik Linux konteynerida. Wine o‘zining alohida registri va diskidan foydalanadi.
set -eu
test -f /.dockerenv && test "$(id -u)" -ne 0 && test "$#" = 2 || exit 2
packages=$(realpath "$1")
payload=$(realpath "$2")
work=$(mktemp -d)
export WINEPREFIX="$work/prefix" WINEARCH=win64 WINEDEBUG=-all WINEDLLOVERRIDES=mscoree,mshtml=
wine=/usr/lib/wine/wine64
trap '/usr/lib/wine/wineserver -k >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
"$wine" wineboot --init
drive="$WINEPREFIX/drive_c"
app="$drive/Program Files/NetSchool Student"
profile="$drive/ProgramData/NetSchool/companion"
test ! -e "$app" && test ! -e "$profile"
result=0
"$wine" "$packages/bootstrap/NetSchool-Student-Setup.exe" --verify-only > "$work/out" 2> "$work/err" || result=$?
cat "$work/out" "$work/err"
test "$result" = 3
hash=$(sha256sum "$packages/current/NetSchool-Student.msi" | cut -d ' ' -f 1)
grep -Fiq "MSI SHA-256: $hash" "$work/out"
grep -Fq 'Setup Authenticode: WinVerifyTrust 0x800B0100' "$work/err"
grep -Fq 'MSI Authenticode: WinVerifyTrust 0x800B0100' "$work/err"
test ! -e "$app" && test ! -e "$profile"
test -z "$(find "$drive/ProgramData" -maxdepth 1 -name 'NetSchool-Setup-*' -print)"
mkdir -p "$profile"
cat > "$profile/device.json" <<'JSON'
{"deviceId":"7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a","hubOrigin":"https://hub.school.lan:8443","siteId":"1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5","enrolledAt":"2026-11-02T08:00:00.000Z","publicKey":"MCowBQYDK2VwAyEAB-6IXQtc1VRsO6gLGRICUpcnFXx8MtuxtI4raReXBBg"}
JSON
printf 'b04-key-fixture\n' > "$profile/device.key"
(cd "$profile" && sha256sum device.json device.key) > "$work/profile.sha256"

msi() {
    mode=$1
    phase=$2
    log=$3
    path=$("$wine" winepath -w "$packages/$phase/NetSchool-Student.msi")
    "$wine" msiexec "$mode" "$path" /qn /norestart '/L*v' "C:\\$log.log"
}
check_profile() { (cd "$profile" && sha256sum -c --quiet "$work/profile.sha256"); }
msi /i previous previous
test -f "$app/b04-old-only.txt"
test -s "$app/Service/NetSchool.Service.exe"
check_profile
msi /i current current
diff -qr "$payload" "$app"
check_profile
svc='HKLM\SYSTEM\CurrentControlSet\Services\NetSchoolStudent'
"$wine" reg query "$svc" /v ObjectName | grep -Fi 'NT AUTHORITY\LocalService'
"$wine" reg query "$svc" /v Start | grep -E 'REG_DWORD[[:space:]]+0x3'
"$wine" reg query "$svc" /v ImagePath
if msi /i previous downgrade; then
    echo 'Quyi versiya qabul qilindi.' >&2; exit 1
fi
grep -Eq '^Property\([CS]\): NEWERSTUDENT = \{[[:xdigit:]-]+\}' "$drive/downgrade.log"
diff -qr "$payload" "$app"
msi /x current uninstall
test ! -e "$app"
if "$wine" reg query "$svc" >/dev/null 2>&1; then echo 'SCM qaydi qoldi.' >&2; exit 1; fi
check_profile
echo 'Wine x64: N−1 o‘rnatildi, N ga yangilandi, quyi versiya rad etildi, N olib tashlandi va profil saqlandi.'
