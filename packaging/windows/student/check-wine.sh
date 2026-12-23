#!/bin/sh
# Faqat bir martalik Linux konteynerida. Wine o‘zining alohida registri va diskidan foydalanadi.
# `release` rejimi (E04): scripts/release-dotnet.mjs ning ikki reliz katalogi, N−1 o‘rnatish, N ga yangilash, olib tashlash.
# `rollback` rejimi (E05): o‘sha yurish va keyin N−1 qayta o‘rnatiladi (operator yo‘li), Electron qaytmaganini tekshiradi.
# Xizmatni ishga tushiradigan paket Wine’da o‘rnatilmaydi: 4-argument `check-build.sh wine` yasagan nusxalar katalogi.
set -eu
test -f /.dockerenv && test "$(id -u)" -ne 0 || exit 2
usage() {
    echo "Foydalanish: sh check-wine.sh PAKETLAR JORIY_PAYLOAD [OLDINGI_PAYLOAD]" >&2
    echo "             sh check-wine.sh release|rollback N−1_RELIZ_KATALOGI N_RELIZ_KATALOGI [WINE_NUSXALAR]" >&2
    exit 2
}
die() { printf 'check-wine: %s\n' "$*" >&2; exit 1; }
release=0
rollback=0
case "${1:-}" in
release|rollback)
    case $# in 3|4) ;; *) usage ;; esac
    release=1
    if [ "$1" = rollback ]; then rollback=1; fi
    n1=$(realpath "$2")
    n=$(realpath "$3")
    wine_copies=
    if [ "$#" -eq 4 ]; then wine_copies=$(realpath "$4"); fi
    ;;
*)
    case $# in 2|3) ;; *) usage ;; esac
    packages=$(realpath "$1")
    payload=$(realpath "$2")
    ;;
esac
work=$(mktemp -d)
export WINEPREFIX="$work/prefix" WINEARCH=win64 WINEDEBUG=-all WINEDLLOVERRIDES=mscoree,mshtml=
wine=/usr/lib/wine/wine64
cleanup() {
    /usr/lib/wine/wineserver -k >/dev/null 2>&1 || true
    if [ -n "${desktop:-}" ]; then wait "$desktop" 2>/dev/null || true; fi
    rm -rf "$work"
}
trap cleanup EXIT
# Faqat release-dotnet.mjs yozadigan ikki fazoli JSON ning yuqori darajadagi qiymati.
field() { sed -n "s/^  \"$1\": \"\{0,1\}\([^\",]*\)\"\{0,1\},\{0,1\}\$/\1/p" "$2"; }
# release-manifest.json faqat verify o‘tganda yoziladi; baytlar undan beri o‘zgarmagan bo‘lsin. Skan natijasi bu yerda
# tekshirilmaydi: lab `verify --scan-allow` bilan ham manifest yozadi (package-scan alohida yurgiziladi).
check_release() {
    m="$1/release-manifest.json"
    test -f "$m" || die "$1: release-manifest.json yo‘q (verify o‘tmagan)"
    [ "$(field role "$m")" = student ] || die "$1: talaba relizi emas"
    for pair in staged/NetSchool-Student.msi:msiSha256 setup/NetSchool-Student-Setup.exe:setupSha256; do
        [ "$(sha256sum "$1/${pair%:*}" | cut -d ' ' -f 1)" = "$(field "${pair#*:}" "$m")" ] ||
            die "$1: ${pair%:*} verify dan keyin o‘zgargan"
    done
    # payload/ Setup ichidagi manifest bilan bir xil bo‘lsin: o‘rnatilgan fayllar u bilan solishtiriladi.
    sed -n '/^  "files": {$/,/^  }/s/^    "\(.*\)": "\([0-9a-f]\{64\}\)",\{0,1\}$/\2  .\/\1/p' "$1/staged/manifest.json" |
        LC_ALL=C sort > "$work/manifest.sha256"
    (cd "$1/payload" && find . -type f -exec sha256sum {} +) | LC_ALL=C sort | cmp -s - "$work/manifest.sha256" ||
        die "$1: payload/ staged/manifest.json ga mos emas"
}
if [ "$release" = 1 ]; then
    check_release "$n1"
    check_release "$n"
    old=$(field version "$n1/release-manifest.json")
    new=$(field version "$n/release-manifest.json")
    [ "$old" != "$new" ] && [ "$(printf '%s\n%s\n' "$old" "$new" | sort -V | head -n 1)" = "$old" ] ||
        die "N−1 versiyasi ($old) N versiyasidan ($new) kichik bo‘lishi kerak"
    mkdir "$work/packages"
    ln -s "$n1/staged" "$work/packages/previous"
    ln -s "$n/staged" "$work/packages/current"
    if [ -n "$wine_copies" ]; then ln -s "$wine_copies" "$work/packages/wine"; fi
    packages="$work/packages"
    payload="$n/payload"
fi
# Yangi prefiksni birinchi Wine buyrug‘i o‘zi yaratadi. Ikkinchi wineboot ikki SCM nusxasini ishga tushirishi mumkin.
"$wine" cmd.exe /d /c ver > /dev/null
# Xvfb sessiyasi davomida bitta SCM ishlashi uchun oddiy Wine oynasi ochiq turadi.
"$wine" notepad.exe > /dev/null 2>&1 &
desktop=$!
drive="$WINEPREFIX/drive_c"
app="$drive/Program Files/NetSchool Student"
data="$drive/ProgramData/NetSchool"
profile="$data/companion"
test ! -e "$app" && test ! -e "$profile" || exit 1
verify_only() {
    result=0
    "$wine" "$1" --verify-only > "$work/out" 2> "$work/err" || result=$?
    cat "$work/out" "$work/err"
}
if [ "$release" = 1 ]; then
    # Wine’da imzo zanjiri isbot bo‘lmaydi (B04), shuning uchun 0 yoki 3. Setup ochilishi va ichki MSI xeshi tekshiriladi.
    for dir in "$n1" "$n"; do
        verify_only "$dir/setup/NetSchool-Student-Setup.exe"
        case $result in 0|3) ;; *) die "$dir: Setup --verify-only kodi $result" ;; esac
        grep -Fiq "MSI SHA-256: $(field msiSha256 "$dir/release-manifest.json")" "$work/out" ||
            die "$dir: Setup ichidagi MSI reliznikiga mos emas"
    done
else
    verify_only "$packages/bootstrap/NetSchool-Student-Setup.exe"
    test "$result" = 3
    hash=$(sha256sum "$packages/current/NetSchool-Student.msi" | cut -d ' ' -f 1)
    grep -Fiq "MSI SHA-256: $hash" "$work/out"
    grep -Fq 'Setup Authenticode: WinVerifyTrust 0x800B0100' "$work/err"
    grep -Fq 'MSI Authenticode: WinVerifyTrust 0x800B0100' "$work/err"
fi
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
# O‘tish qilingan PC: Go helper qoldirgan shaxs fayllari (Companion profili yonida, native/helper/internal/layout).
# Keyingi hamma qadamda baytma-bayt o‘zgarmasligi shart.
helper="$data/helper"
mkdir "$helper"
for name in helper.key device.json hub-ca.pem; do printf 'sinov %s\n' "$name" > "$helper/$name"; done
(cd "$helper" && sha256sum helper.key device.json hub-ca.pem) > "$work/helper.sha256"
# ProgramData\NetSchool ning to‘liq holati: qo‘shilgan, o‘chgan va o‘zgargan fayl ham ko‘rinadi.
snapshot() {
    (cd "$data" && find . -mindepth 1 -printf '%y %P\n' | LC_ALL=C sort && find . -type f -exec sha256sum {} + | LC_ALL=C sort)
}
if [ "$release" = 1 ]; then snapshot > "$work/data.before"; fi

# Eski B04 paketi (N−1): Watch.exe bor, xizmat LocalService va qo‘lda, NETSCHOOLROLLBACK va o‘chirish amali yo‘q.
msi() {
    mode=$1
    phase=$2
    log=$3
    code=0
    shift 3
    source="$packages/$phase/NetSchool-Student.msi"
    # check-build.sh yasagan Wine nusxasi (xizmatni ishga tushirmaydi) bo‘lsa, shu ishlatiladi.
    if [ -f "$packages/wine/$phase/NetSchool-Student.msi" ]; then source="$packages/wine/$phase/NetSchool-Student.msi"; fi
    path=$("$wine" winepath -w "$source")
    # O‘chirishda MSI `NetSchool.Service.exe uninstall` ni chaqiradi: .NET uchun Wine’ning mscoree’si kerak (o‘chiq bo‘lsa
    # "Module not found"). winedbg o‘chiq: yiqilgan amal tekshiruvni osib qo‘ymasin. eventlog kanali: amalning sababi shu yerda.
    WINEDEBUG=-all,err+eventlog WINEDLLOVERRIDES='mshtml=;mscoree=b;winedbg.exe=d' \
        "$wine" msiexec "$mode" "$path" "$@" /qn /norestart '/L*v' "C:\\$log.log" > "$work/$log.trace" 2>&1 || code=$?
    # Mac'dagi Rosetta ba'zan jarayonni yiqitadi. Wine 10 RemoveExistingProducts ichki msiexec kodini o'qimaydi: ichki o'chirish
    # yarmida uzilsa ham tashqi msiexec 0 qaytaradi va ikkala mahsulot qaydda qoladi. Bu yurishdan xulosa chiqarilmaydi.
    if grep -aq 'rosetta error' "$work/$log.trace"; then
        grep -a 'rosetta error' "$work/$log.trace" >&2
        die "$log: Rosetta jarayonni yiqitdi (muhit xatosi, paket natijasi emas): sinovni boshidan qayta yurgizing."
    fi
    [ "$code" = 0 ] || { tail -n 5 "$work/$log.trace" >&2; return "$code"; }
}
# Wine’da LocalSystem yo‘q (xizmat jarayonlari ham oddiy foydalanuvchida yuradi), shuning uchun haqiqiy o‘chirish amali bu yerda
# har doim rad etadi. Hayot sikli qadamlarida (yangilash va o‘chirish) u hech narsa qilmaydigan dastur bilan almashtiriladi,
# amalning o‘zi oxirgi qadamda tekshiriladi. Wine yana UPGRADINGPRODUCTCODE ni qo‘ymaydi: amal yangilashda ham chaqiriladi.
no_action() {
    cp "$drive/windows/system32/attrib.exe" "$app/Service/NetSchool.Service.exe"
}
# Ikki argumentli eski sinovda N−1 tarkibi check-build.sh dagi ikki o‘zgarishdan hosil bo‘ladi.
if [ "$release" = 1 ]; then
    previous="$n1/payload"
elif [ "$#" -eq 3 ]; then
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
# B04 paketi NETSCHOOLROLLBACK ni bilmaydi: u bilan yangilanishdan qaytish qadami o‘tkazib yuborilardi.
if [ "$rollback" = 1 ] && [ "$b04" = 1 ]; then
    die "rollback rejimiga B04 N−1 ($old) berilgan (NetSchool.Watch.exe bor): N−1 D18 yoki undan keyingi reliz bo‘lishi kerak."
fi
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
    (cd "$helper" && sha256sum -c --quiet "$work/helper.sha256")
    if [ "$release" = 1 ]; then
        snapshot | diff "$work/data.before" - >&2 || die 'ProgramData\NetSchool o‘zgardi.'
    fi
}
# Mavjud Winsock2 qatori so‘rov haqiqatan SCM kalitlarini sanaganini tasdiqlaydi.
list_services() {
    timeout 3 "$wine" reg query "$services" > "$work/services.raw" || return 1
    tr -d '\r' < "$work/services.raw" > "$work/services.list" || return 1
    grep -Fxiq "$services\Winsock2" "$work/services.list"
}
# O‘rnatishdan oldingi ro‘yxatdan NetSchoolStudent dan boshqa har qanday farq (qo‘shilgan yoki o‘chgan).
other_services() {
    LC_ALL=C sort "$work/services.list" | LC_ALL=C comm -3 "$work/services.base" - | tr -d '\t' |
        grep -Fxiv -- "$svc" || true
}
# Ikki reliz payload i bir xil bo‘lishi mumkin: yangilanish faqat mahsulot qaydidan aniq ko‘rinadi.
uninstall='HKEY_LOCAL_MACHINE\Software\Microsoft\Windows\CurrentVersion\Uninstall'
check_products() { # qaydda qolishi kerak bo‘lgan yagona paket: previous, current yoki none
    timeout 6 "$wine" reg query "$uninstall" > "$work/arp.raw" || die 'MSI mahsulot qaydlari o‘qilmadi.'
    tr -d '\r' < "$work/arp.raw" > "$work/arp.list"
    for package in previous current; do
        code=$(field productCode "$packages/$package/manifest.json")
        test -n "$code" || die "$package: manifestda productCode yo‘q"
        if grep -Fxiq -- "$uninstall\\$code" "$work/arp.list"; then found=1; else found=0; fi
        if [ "$package" = "$1" ]; then want=1; else want=0; fi
        [ "$found" = "$want" ] || die "MSI qaydi noto‘g‘ri: $package paketi $found, kutilgani $want"
        [ "$want" = 1 ] || continue
        version=$(field version "$packages/$package/manifest.json")
        timeout 6 "$wine" reg query "$uninstall\\$code" /v DisplayVersion | tr -d '\r' |
            grep -Eq "REG_SZ[[:blank:]]+$version\$" || die "MSI qaydidagi versiya $version emas"
        echo "MSI qaydi: faqat $version."
    done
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
check_installed() {
    case "$1" in
        previous) account=$previous_account; start=$previous_start ;;
        *) account='LocalSystem'; start=0x2 ;;
    esac
    layout "$app" > "$work/installed.layout"
    cmp "$work/$1.layout" "$work/installed.layout"
    (cd "$app" && sha256sum -c --quiet "$work/$1.sha256")
    check_sentinels
    # MSI qaytgach Wine SCM so‘rovi va qaydi darhol ko‘rinmasligi mumkin (check_removed dagi kabi cheklangan kutish).
    for attempt in 1 2 3 4 5 6 7 8; do
        if query_service 0 && list_services && grep -Fxiq "$svc" "$work/services.list"; then break; fi
        if [ "$attempt" = 8 ]; then
            echo 'SCM so‘rovi o‘rnatilgan NetSchoolStudent xizmatini tasdiqlamadi.' >&2
            exit 1
        fi
        sleep 0.5
    done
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
    if [ "$release" = 1 ]; then
        extra=$(other_services)
        [ -z "$extra" ] || die "SCM da NetSchoolStudent dan boshqa o‘zgarish: $extra"
        check_products "$1"
    fi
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
    if [ "$release" = 1 ]; then
        extra=$(other_services)
        [ -z "$extra" ] || die "SCM da olib tashlashdan keyin o‘zgarish qoldi: $extra"
        check_products none
    fi
    echo "$1: ilovadan faqat qo‘shni fayl qoldi, SCM qaydi o‘chdi (so‘rov: $attempt), profil va kalit saqlandi."
}

# Qaytish Electron’ni qaytarmaydi: na uninstall qaydi, na fayli. .NET paketining o‘z qaydi ko‘rinishi so‘rov haqiqatan
# ro‘yxatni o‘qiganini tasdiqlaydi.
no_electron() {
    : > "$work/arp.all"
    for key in "$uninstall" 'HKEY_LOCAL_MACHINE\Software\Wow6432Node\Microsoft\Windows\CurrentVersion\Uninstall' \
        'HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall'; do
        timeout 10 "$wine" reg query "$key" /s >> "$work/arp.all" 2> /dev/null || true
    done
    grep -aq 'NetSchool Student' "$work/arp.all" || die 'uninstall qaydlari o‘qilmadi.'
    if grep -ai 'NetSchool Companion' "$work/arp.all" >&2; then die 'NetSchool Companion uninstall qaydi bor.'; fi
    found=$(find "$drive" \( -iname 'electron*.exe' -o -iname 'NetSchool Companion*.exe' -o -iname app.asar \) -print)
    [ -z "$found" ] || die "Electron qoldig‘i: $found"
}

reference "$previous" previous
reference "$payload" current
if [ "$release" = 1 ]; then
    list_services
    LC_ALL=C sort "$work/services.list" > "$work/services.base"
fi
msi /i previous previous
test ! -e "$app/$neighbor" && test ! -L "$app/$neighbor" || exit 1
cp "$work/neighbor" "$app/$neighbor"
check_installed previous 'N−1 o‘rnatildi'
no_action
msi /i current upgrade
check_installed current 'N ga yangilandi'
echo 'N−1 dan yangilashda profil va helper shaxs fayllari baytma-bayt saqlandi.'
if msi /i previous downgrade; then
    echo 'Quyi versiya qabul qilindi.' >&2; exit 1
fi
grep -Eq '^Property\([CS]\): NEWERSTUDENT = \{[[:xdigit:]-]+\}' "$drive/downgrade.log"
check_installed current 'Bevosita quyi versiya rad etildi'
# Yangilanishdan qaytish (drayver buyrug‘i): yangiroq paket o‘rnatilgan holda N−1 bitta tranzaksiyada. B04 paketi buni
# bilmaydi, shuning uchun faqat shu build’ning N−1 ida.
if [ "$b04" = 0 ]; then
    no_action
    msi /i previous rollback NETSCHOOLROLLBACK=1
    check_installed previous 'NETSCHOOLROLLBACK bilan N−1 ga qaytildi'
    # Drayver har qanday yiqilgan o'rnatishdan keyin shu buyruqni beradi: N−1 hali o'rnatilgan bo'lsa hech narsa o'zgarmaydi.
    msi /i previous noop NETSCHOOLROLLBACK=1
    check_installed previous 'N−1 ustida qaytish buyrug‘i: o‘zgarmadi'
    no_action
    msi /i current again
    check_installed current 'N qayta o‘rnatildi (qaytishdan keyin)'
fi
no_action
msi /x current remove-current
grep -aq 'RestoreRestrictions' "$drive/remove-current.log"
check_removed 'N olib tashlandi'
if [ "$release" = 1 ] && [ "$rollback" = 0 ]; then
    echo "check-wine release: $old o‘rnatildi, $new ga yangilandi va olib tashlandi (Wine mashqi, fizik qabul emas)."
    exit 0
fi
# Operator yo‘li (`rollback`, E05 2-yo‘l) oddiy o‘rnatish bo‘lib qoladi: quyidagi uzilish holati faqat standart sinovda.
if [ "$b04" = 0 ] && [ "$rollback" = 0 ]; then
    # Elektr yangilash o‘rtasida uzilgan holat: xizmat kaliti va buyruq belgisi yozilgan, mahsulot esa qayd etilmagan.
    command='"C:\Program Files\NetSchool Student\Service\NetSchool.Service.exe" --student-service'
    "$wine" reg add "$svc" /v Type /t REG_DWORD /d 16 /f > /dev/null
    "$wine" reg add "$svc" /v ImagePath /t REG_EXPAND_SZ /d "$command" /f > /dev/null
    "$wine" reg add 'HKLM\Software\NetSchool\StudentInstaller' /v ServiceCommand /t REG_EXPAND_SZ /d "$command" /f > /dev/null
    msi /i previous recover NETSCHOOLROLLBACK=1
else
    msi /i previous recover
fi
check_installed previous 'N−1 qayta o‘rnatildi'
if [ "$enrolled" = 1 ]; then
    empty_restored
    copy_enrollment "$profile" /b04-restored
    (cd /b04-restored && sha256sum -c --quiet "$work/profile.sha256")
    echo 'Qayta o‘rnatilgan N−1 profilidan uchta sinov fayli xesh bo‘yicha tekshirildi.'
fi
if [ "$rollback" = 1 ]; then
    no_electron
    echo "check-wine rollback: $old → $new → olib tashlandi → $old; profil va helper.key baytma-bayt, SCM da faqat NetSchoolStudent, Electron yo‘q (Wine mashqi, fizik qabul emas)."
    exit 0
fi
no_action
msi /x previous remove-previous
check_removed 'N−1 olib tashlandi'
# Haqiqiy amal. Bu hisob LocalSystem emas, shuning uchun u 1 va sababini qaytaradi, o‘chirish esa bekor bo‘ladi: fayllar va
# xizmat qaydi qoladi. Oxirgi qadam: Wine muvaffaqiyatsiz o‘chirishdan mahsulot qaydini tiklamaydi.
msi /i current blocked-install
check_installed current 'N qayta o‘rnatildi'
reason='LocalSystem hisobi talab qilinadi'
code=0
WINEDLLOVERRIDES='mshtml=;mscoree=b;winedbg.exe=d' "$wine" "$app/Service/NetSchool.Service.exe" uninstall > "$work/direct" 2>&1 || code=$?
if [ "$code" != 1 ] || ! grep -aq "$reason" "$work/direct"; then
    echo "O‘chirish amali 1 va sababini qaytarmadi (kod $code)." >&2; cat "$work/direct" >&2; exit 1
fi
if msi /x current blocked-current; then
    echo 'Amal rad etgan bo‘lsa ham o‘chirish muvaffaqiyatli bo‘ldi.' >&2; exit 1
fi
if ! grep -aq "$reason" "$work/blocked-current.trace" || grep -aq 'Unhandled exception' "$work/blocked-current.trace"; then
    echo 'O‘chirish amalning o‘z sababi bilan emas, boshqa narsadan bekor bo‘ldi.' >&2; cat "$work/blocked-current.trace" >&2; exit 1
fi
check_installed current 'Amal rad etdi (exit 1, sababi bilan): o‘chirish bekor qilindi'
