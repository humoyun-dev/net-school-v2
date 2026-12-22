#!/bin/sh
# Faqat bir martalik Linux konteynerida. Wine o‘zining alohida registri va diskidan foydalanadi.
set -eu
test -f /.dockerenv && test "$(id -u)" -ne 0 || exit 2
case $# in
    2|3) ;;
    *) echo "Foydalanish: sh check-wine.sh PAKETLAR JORIY_PAYLOAD [OLDINGI_PAYLOAD]" >&2; exit 2 ;;
esac
packages=$(realpath "$1")
payload=$(realpath "$2")
work=$(mktemp -d)
export WINEPREFIX="$work/prefix" WINEARCH=win64 WINEDEBUG=-all WINEDLLOVERRIDES=mscoree,mshtml=
wine=/usr/lib/wine/wine64
cleanup() {
    /usr/lib/wine/wineserver -k >/dev/null 2>&1 || true
    if [ -n "${desktop:-}" ]; then wait "$desktop" 2>/dev/null || true; fi
    rm -rf "$work"
}
trap cleanup EXIT
# Yangi prefiksni birinchi Wine buyrug‘i o‘zi yaratadi. Ikkinchi wineboot ikki SCM nusxasini ishga tushirishi mumkin.
"$wine" cmd.exe /d /c ver > /dev/null
# Xvfb sessiyasi davomida bitta SCM ishlashi uchun oddiy Wine oynasi ochiq turadi.
"$wine" notepad.exe > /dev/null 2>&1 &
desktop=$!
drive="$WINEPREFIX/drive_c"
app="$drive/Program Files/NetSchool Student"
profile="$drive/ProgramData/NetSchool/companion"
test ! -e "$app" && test ! -e "$profile" || exit 1
result=0
"$wine" "$packages/bootstrap/NetSchool-Student-Setup.exe" --verify-only > "$work/out" 2> "$work/err" || result=$?
cat "$work/out" "$work/err"
test "$result" = 3
hash=$(sha256sum "$packages/current/NetSchool-Student.msi" | cut -d ' ' -f 1)
grep -Fiq "MSI SHA-256: $hash" "$work/out"
grep -Fq 'Setup Authenticode: WinVerifyTrust 0x800B0100' "$work/err"
grep -Fq 'MSI Authenticode: WinVerifyTrust 0x800B0100' "$work/err"
test ! -e "$app" && test ! -e "$profile" || exit 1
test -z "$(find "$drive/ProgramData" -maxdepth 1 -name 'NetSchool-Setup-*' -print)"
mkdir -p "$profile"
copy_enrollment() (
    umask 077
    for name in device.json device.key hub-ca.pem; do
        test -f "$1/$name" && test ! -L "$1/$name" || exit 1
        test ! -e "$2/$name" && test ! -L "$2/$name" || exit 1
        cp -- "$1/$name" "$2/$name"
    done
)
empty_restored() {
    test -d /b04-restored && test ! -L /b04-restored && test -z "$(find /b04-restored -mindepth 1 -print -quit)"
}
enrolled=${B04_ENROLLED_FIXTURE:-0}
case "$enrolled" in
1)
    # Nest sinovi yaratgan vaqtinchalik profil. Kalit va boshqa ma’lumot jurnalga chiqmaydi.
    findmnt -n -T /b04-enrolled -o VFS-OPTIONS | grep -Eq '(^|,)ro(,|$)'
    empty_restored
    copy_enrollment /b04-enrolled "$profile"
    (cd "$profile" && sha256sum device.json device.key hub-ca.pem) > "$work/profile.sha256"
    ;;
0)
cat > "$profile/device.json" <<'JSON'
{"deviceId":"7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a","hubOrigin":"https://hub.school.lan:8443","siteId":"1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5","enrolledAt":"2026-11-02T08:00:00.000Z","publicKey":"MCowBQYDK2VwAyEAB-6IXQtc1VRsO6gLGRICUpcnFXx8MtuxtI4raReXBBg"}
JSON
printf 'b04-key-fixture\n' > "$profile/device.key"
    (cd "$profile" && sha256sum device.json device.key) > "$work/profile.sha256"
    ;;
*) echo 'B04_ENROLLED_FIXTURE qiymati 0 yoki 1 bo‘lishi kerak.' >&2; exit 2 ;;
esac

# Eski B04 paketi (N−1): Watch.exe bor, xizmat LocalService va qo‘lda, NETSCHOOLROLLBACK va o‘chirish amali yo‘q.
msi() {
    mode=$1
    phase=$2
    log=$3
    shift 3
    source="$packages/$phase/NetSchool-Student.msi"
    # check-build.sh yasagan Wine nusxasi (xizmatni ishga tushirmaydi) bo‘lsa, shu ishlatiladi.
    if [ -f "$packages/wine/$phase/NetSchool-Student.msi" ]; then source="$packages/wine/$phase/NetSchool-Student.msi"; fi
    path=$("$wine" winepath -w "$source")
    # O‘chirishda MSI `NetSchool.Service.exe uninstall` ni chaqiradi: .NET uchun Wine’ning mscoree’si kerak (o‘chiq bo‘lsa
    # "Module not found"). winedbg o‘chiq: yiqilgan amal tekshiruvni osib qo‘ymasin.
    # Wine RemoveExistingProducts da UPGRADINGPRODUCTCODE ni qo‘ymaydi, shuning uchun bu yerda amal yangilashda ham yuradi.
    WINEDLLOVERRIDES='mshtml=;mscoree=b;winedbg.exe=d' "$wine" msiexec "$mode" "$path" "$@" /qn /norestart '/L*v' "C:\\$log.log"
}
# Ikki argumentli eski sinovda N−1 tarkibi check-build.sh dagi ikki o‘zgarishdan hosil bo‘ladi.
if [ "$#" -eq 3 ]; then
    previous=$(realpath "$3")
else
    previous="$work/previous"
    cp -R "$payload" "$previous"
    printf '\n' >> "$previous/NetSchool.Student.deps.json"
    printf 'B04\n' > "$previous/b04-old-only.txt"
fi

b04=0
previous_account='LocalSystem' previous_start=0x2
if [ -e "$previous/NetSchool.Watch.exe" ]; then
    b04=1
    previous_account='NT AUTHORITY\\LocalService' previous_start=0x3
fi
# O‘tish qilingan PC: Go helper qoldirgan shaxs fayllari. Faqat B04 dan yangilashda (o‘chirish amali yo‘q paket):
# Wine yaratgan `helper` katalogi ishonchsiz, amal esa yangilashda ham yurib, uni rad etardi.
helper="$drive/ProgramData/NetSchool/helper"
neighbor=b04-foreign.txt
services='HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Services'
svc="$services\NetSchoolStudent"
printf 'O‘rnatgichga tegishli bo‘lmagan sinov fayli.\n' > "$work/neighbor"
layout() {
    (cd "$1" && find . -mindepth 1 ! -path "./$neighbor" -printf '%y %P\0') | LC_ALL=C sort -z
}
reference() {
    test -s "$1/NetSchool.Student.exe" && test -s "$1/Service/NetSchool.Service.exe" || exit 1
    test ! -e "$1/$neighbor" && test ! -L "$1/$neighbor" || exit 1
    layout "$1" > "$work/$2.layout"
    (cd "$1" && find . -type f -exec sha256sum {} +) > "$work/$2.sha256"
}
check_sentinels() {
    (cd "$profile" && sha256sum -c --quiet "$work/profile.sha256")
    test -f "$app/$neighbor" && test ! -L "$app/$neighbor" || exit 1
    cmp "$work/neighbor" "$app/$neighbor"
}
# Mavjud Winsock2 qatori so‘rov haqiqatan SCM kalitlarini sanaganini tasdiqlaydi.
list_services() {
    timeout 3 "$wine" reg query "$services" > "$work/services.raw" || return 1
    tr -d '\r' < "$work/services.raw" > "$work/services.list" || return 1
    grep -Fxiq "$services\Winsock2" "$work/services.list"
}
# cmd xato kodini Unix chiqish kodiga qisqartirilishidan oldin yozadi (1060 = xizmat yo‘q).
printf '%s\r\n' '@echo off' 'sc.exe query NetSchoolStudent' 'echo B04-SCM=%errorlevel%' 'exit /b 0' > "$drive/b04-query.cmd"
query_service() {
    kill -0 "$desktop" || return 1
    timeout 6 "$wine" cmd.exe /d /c 'C:\b04-query.cmd' > "$work/sc.raw" || return 1
    tr -d '\r' < "$work/sc.raw" > "$work/sc.list" || return 1
    grep -Fxq "B04-SCM=$1" "$work/sc.list" || return 1
    if [ "$1" = 0 ]; then grep -Fxiq 'SERVICE_NAME: NetSchoolStudent' "$work/sc.list"; fi
}
check_helper() {
    test "$b04" = 1 || return 0
    (cd "$helper" && sha256sum -c --quiet "$work/helper.sha256")
}
check_installed() {
    case "$1" in
        previous) account=$previous_account; start=$previous_start ;;
        *) account='LocalSystem'; start=0x2 ;;
    esac
    layout "$app" > "$work/installed.layout"
    cmp "$work/$1.layout" "$work/installed.layout"
    (cd "$app" && sha256sum -c --quiet "$work/$1.sha256")
    check_sentinels
    if ! query_service 0; then
        echo 'SCM so‘rovi o‘rnatilgan NetSchoolStudent xizmatini tasdiqlamadi.' >&2
        exit 1
    fi
    list_services
    grep -Fxiq "$svc" "$work/services.list"
    "$wine" reg query "$svc" /v ObjectName | tr -d '\r' | grep -Eiq "REG_SZ[[:blank:]]+$account\$"
    "$wine" reg query "$svc" /v Start | tr -d '\r' | grep -Eq "REG_DWORD[[:blank:]]+$start\$"
    # NetSchool xizmatlaridan faqat talaba xizmati.
    test "$(grep -ci '\\NetSchool' "$work/services.list")" = 1
    if [ "$1" = current ]; then
        test -z "$(find "$app" \( -iname 'NetSchool.Watch.exe' -o -iname 'electron*' -o -iname 'msedgewebview2*' -o -iname 'WebView2*' \) -print)"
    fi
    image=$("$wine" reg query "$svc" /v ImagePath | tr -d '\r' |
        sed -nE 's/^[[:blank:]]*ImagePath[[:blank:]]+REG_(EXPAND_)?SZ[[:blank:]]+//p')
    exe='C:\Program Files\NetSchool Student\Service\NetSchool.Service.exe'
    # Wine 10 SCM qo‘shtirnoqsiz yo‘lni ham saqlaydi. Bu sinov xizmatni ishga tushirmaydi.
    case "$image" in
        "$exe --student-service"|\""$exe"\"' --student-service') ;;
        *) echo 'SCM xizmat yo‘li yoki argumenti noto‘g‘ri.' >&2; exit 1 ;;
    esac
    echo "$2: $(wc -l < "$work/$1.sha256") ta fayl xeshi, tarkib, SCM va sinov fayllari mos."
}
check_removed() {
    layout "$app" > "$work/installed.layout"
    test ! -s "$work/installed.layout"
    # MSI qaytgach Wine SCM qaydi qisqa muddat saqlanishi mumkin. Uni o‘chirmay, natijani kutamiz.
    for attempt in 1 2 3 4 5 6 7 8; do
        scm_absent=0
        query_service 1060 && scm_absent=1
        if list_services && ! grep -Fxiq "$svc" "$work/services.list" && [ "$scm_absent" = 1 ]; then break; fi
        if [ "$attempt" = 8 ]; then
            echo "Xizmatning SCM va registrdan o‘chishi tasdiqlanmadi (SCM 1060: $scm_absent)." >&2
            exit 1
        fi
        sleep 0.25
    done
    check_sentinels
    echo "$1: ilovadan faqat qo‘shni fayl qoldi, SCM qaydi o‘chdi (so‘rov: $attempt), profil va kalit saqlandi."
}

reference "$previous" previous
reference "$payload" current
msi /i previous previous
test ! -e "$app/$neighbor" && test ! -L "$app/$neighbor" || exit 1
cp "$work/neighbor" "$app/$neighbor"
check_installed previous 'N−1 o‘rnatildi'
if [ "$b04" = 1 ]; then
    mkdir -p "$helper"
    for name in helper.key device.json hub-ca.pem; do printf 'sinov %s\n' "$name" > "$helper/$name"; done
    (cd "$helper" && sha256sum helper.key device.json hub-ca.pem) > "$work/helper.sha256"
fi
msi /i current upgrade
check_installed current 'N ga yangilandi'
check_helper
if [ "$b04" = 1 ]; then
    echo 'N−1 (B04) dan yangilashda profil va helper shaxs fayllari baytma-bayt saqlandi.'
    # Keyingi qadamlardagi o‘chirish amali Wine’ning ishonchsiz katalogini rad etadi.
    rm -rf "$helper"
    b04=0
    b04_previous=1
else
    b04_previous=0
fi
if msi /i previous downgrade; then
    echo 'Quyi versiya qabul qilindi.' >&2; exit 1
fi
grep -Eq '^Property\([CS]\): NEWERSTUDENT = \{[[:xdigit:]-]+\}' "$drive/downgrade.log"
check_installed current 'Bevosita quyi versiya rad etildi'
# Yangilanishdan qaytish (drayver buyrug‘i): yangiroq paket o‘rnatilgan holda N−1 bitta tranzaksiyada. B04 paketi buni
# bilmaydi, shuning uchun faqat shu build’ning N−1 ida.
if [ "$b04_previous" = 0 ]; then
    msi /i previous rollback NETSCHOOLROLLBACK=1
    check_installed previous 'NETSCHOOLROLLBACK bilan N−1 ga qaytildi'
    msi /i current again
    check_installed current 'N qayta o‘rnatildi (qaytishdan keyin)'
fi
msi /x current remove-current
grep -aq 'RestoreRestrictions' "$drive/remove-current.log"
check_removed 'N olib tashlandi'
msi /i previous recover
check_installed previous 'N−1 qayta o‘rnatildi'
if [ "$enrolled" = 1 ]; then
    empty_restored
    copy_enrollment "$profile" /b04-restored
    (cd /b04-restored && sha256sum -c --quiet "$work/profile.sha256")
    echo 'Qayta o‘rnatilgan N−1 profilidan uchta sinov fayli xesh bo‘yicha tekshirildi.'
fi
msi /x previous remove-previous
check_removed 'N−1 olib tashlandi'
# Cheklovni qaytarib bo‘lmasa (bu yerda: Wine yaratgan `helper` katalogi ishonchsiz) o‘chirish bekor bo‘ladi: amal xato
# qaytaradi, fayllar va xizmat qaydi qoladi. Oxirgi qadam: Wine muvaffaqiyatsiz o‘chirishdan mahsulot qaydini tiklamaydi.
msi /i current blocked-install
check_installed current 'N qayta o‘rnatildi'
mkdir -p "$drive/ProgramData/NetSchool/helper"
if msi /x current blocked-current; then
    echo 'Cheklov qaytmagan bo‘lsa ham o‘chirish muvaffaqiyatli bo‘ldi.' >&2; exit 1
fi
check_installed current 'Cheklov qaytmadi: o‘chirish bekor qilindi'
