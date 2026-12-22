#!/bin/sh
# E02 imzolash quvurining lab sinovi (Mac/Linux, tarmoqsiz Docker). Tashkilot sertifikati ishlatilmaydi:
# vaqtinchalik "NetSchool LAB — not for release" CA, kalitlar repodan tashqarida va chiqishda o'chiriladi.
# Bu mashq: natija hech qachon fizik Windows qabuli (E07.imzo) o'rnini bosmaydi.
#   sh packaging/windows/check-signing-lab.sh        (NETSCHOOL_LAB_ROLES="teacher" bilan bitta rol; NETSCHOOL_LAB_NO_WINE=1 Wine'siz)
# Kerak: node, docker (netschool-student-b04-sdk, netschool-teacher-pack:b04, netschool-student-b04-wine), osslsigncode, openssl, python3.
set -eu
root=$(CDPATH= cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
stray="$root/ns-lab-untracked.tmp"
cleanup() { rm -rf "$work"; rm -f "$stray"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
lab="$work/lab"
roles=${NETSCHOOL_LAB_ROLES:-"teacher student"}
skipped=
rel() { node "$root/scripts/release-dotnet.mjs" "$@"; }
quiet() { grep -v '^HTTP failure\|^Failed to get CRL'; }
ok() { echo "OK   $*"; }
fail() { echo "FAIL $*" >&2; exit 1; }
# expect KOD TA'RIF buyruq...: chiqish kodi aynan KOD (0 bo'lmasa "≠0" uchun "nz")
expect() {
    want=$1; title=$2; shift 2
    code=0
    "$@" > "$work/last.log" 2>&1 || code=$?
    if [ "$want" = nz ]; then [ "$code" -ne 0 ] || fail "$title: kod 0 (≠0 kutilgan)"; else [ "$code" -eq "$want" ] || { tail -5 "$work/last.log" >&2; fail "$title: kod $code ($want kutilgan)"; }; fi
    ok "$title (kod $code)"
}
# why MATN: oxirgi buyruq aynan shu sababdan rad etilgan.
why() { grep -q -- "$1" "$work/last.log" || { tail -12 "$work/last.log" >&2; fail "rad etish sababi boshqa ('$1' kutilgan)"; }; }
der_sha() { openssl x509 -in "$1" -outform DER | shasum -a 256 | cut -d ' ' -f 1; }
loose() { find "$1" -type f ! -perm 600; }
scan() { sh "$root/scripts/migration/package-scan.sh" "$@"; }
# signed KATALOG fayl: lab-ko'rinishidagi katalogdagi kalit bilan imzolaydi (TSA ham shu katalogdan).
signed() { env NETSCHOOL_SIGN_LAB_DIR="$1" node "$root/scripts/release-dotnet.mjs" sign "$2" --signer lab; }
# Flot kaliti o'rnidagi bir martalik kalit: bundle faqat shu HOME bilan chaqiriladi.
fake="$work/home"
mkdir -p "$fake/.netschool"
openssl genpkey -algorithm ed25519 -out "$fake/.netschool/update-signing.key" 2> /dev/null
chmod 600 "$fake/.netschool/update-signing.key"
nsb() { env HOME="$fake" "$@"; }
# audited KATALOG: lab nusxasidagi prepare.json ga `audit: true` (faqat mashq uchun).
audited() { node -e 'const fs=require("fs"),p=process.argv[1]+"/prepare.json";fs.writeFileSync(p,JSON.stringify({...JSON.parse(fs.readFileSync(p)),audit:true}))' "$1"; }
# --release musbat yo'li faqat toza daraxtda o'tadi.
tree=$(git -C "$root" status --porcelain --untracked-files=normal)
json() { node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1]));process.stdout.write(String(m[process.argv[2]]))' "$1" "$2"; }

# 1. Lab CA va rad etishlar.
rel lab-ca --dir "$lab" > /dev/null
for f in ca.pem ca.key leaf.pem leaf.key tsa.pem tsa.key tsa-ca.pem tsa-ca.key crl.pem tsa-crl.pem; do
    test -s "$lab/$f" || fail "lab CA fayli yo'q: $f"
done
mkdir "$work/perm"
printf x > "$work/perm/key"
chmod 644 "$work/perm/key"
[ -n "$(loose "$work/perm")" ] || fail "huquq tekshiruvi 0644 faylni ko'rmaydi"
[ -z "$(loose "$lab")" ] || fail "lab kalitlari 0600 emas: $(loose "$lab")"
openssl x509 -in "$lab/ca.pem" -noout -subject | grep -q "NetSchool LAB" || fail "lab CA nomi"
ok "lab-ca: imzo va TSA uchun alohida CA va CRL; fayllar 0600"
expect 2 "lab-ca repo ichida rad etiladi" rel lab-ca --dir "$root/packaging/lab-keys"
test ! -e "$root/packaging/lab-keys" || fail "repo ichida katalog yaratildi"
printf x > "$work/probe.msi"
expect 2 "lab katalogi repo ichida: sign 2" env NETSCHOOL_SIGN_LAB_DIR="$root/packaging" node "$root/scripts/release-dotnet.mjs" sign "$work/probe.msi" --signer lab
expect 2 "--release lab imzosini rad etadi" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" sign "$work/probe.msi" --signer lab --release
expect 2 "kerakli muhit yo'q: sign 2" env -u NETSCHOOL_SIGN_PKCS11_MODULE node "$root/scripts/release-dotnet.mjs" sign "$work/probe.msi" --signer pkcs11

# package-scan: toza katalog 0, electron.dll qo'shilsa 1.
mkdir "$work/scan"
touch "$work/scan/NetSchool.Teacher.exe"
expect 0 "package-scan toza katalogda 0" sh "$root/scripts/migration/package-scan.sh" "$work/scan"
touch "$work/scan/electron.dll"
expect 1 "package-scan electron.dll da 1" sh "$root/scripts/migration/package-scan.sh" "$work/scan"
rm "$work/scan/electron.dll"
for name in msedgewebview2loader.dll WebView2Loader.dll Microsoft.Web.WebView2.Core.dll app.asar chrome_100_percent.pak NetSchool.Watch.exe; do
    touch "$work/scan/$name"
    expect 1 "package-scan $name da 1" sh "$root/scripts/migration/package-scan.sh" "$work/scan"
    rm "$work/scan/$name"
done
printf 'not an msi' > "$work/scan/broken.msi"
expect 2 "package-scan o'qilmaydigan MSI ni toza demaydi" scan "$work/scan"
why "tekshirib bo'lmadi"
mv "$work/scan/broken.msi" "$work/scan/app.zip"
expect 2 "package-scan arxivni toza demaydi" scan "$work/scan"
why "arxiv yoki konteyner"
rm "$work/scan/app.zip"
# M14 dalili: lab muhiti har doim partial va results/ dan tashqarida yoziladi.
expect 0 "package-scan --evidence lab dalilini yozadi" env NETSCHOOL_LAB_EVIDENCE="$work/evidence" sh "$root/scripts/migration/package-scan.sh" --evidence "$work/evidence/m14.json" --hub 1.0.0 --student 0.9.0 --teacher 0.9.0 "$work/scan"
grep -q '"status": "partial"' "$work/evidence/m14.json" && grep -q '"environment": "lab"' "$work/evidence/m14.json" || fail "M14 lab dalili partial emas"
expect 2 "package-scan --evidence --allow bilan rad etiladi" sh "$root/scripts/migration/package-scan.sh" --allow x --evidence "$work/evidence/m14b.json" --hub 1 --student 1 --teacher 1 "$work/scan"
mkdir "$work/empty"
expect 2 "package-scan bo'sh katalogni toza deb hisoblamaydi" sh "$root/scripts/migration/package-scan.sh" "$work/empty"

version=0.9.0
# Vaqtinchalik yangilanish kaliti: talaba prepare ochiq qismini oladi (tartib raqami shunda tanlanadi), bundle yopig'i bilan imzolaydi.
openssl genpkey -algorithm ed25519 -out "$work/update.key" 2> /dev/null
chmod 600 "$work/update.key"
pubkey=$(openssl pkey -in "$work/update.key" -pubout -outform DER | tail -c 32 | base64)
for role in $roles; do
    Role=$(printf %s "$role" | awk '{print toupper(substr($0,1,1)) substr($0,2)}')
    dir="$work/$role"
    allow=""
    echo "== $role"
    # Lab tarmoqsiz: NuGet audit faqat shu yerda o'chiriladi (haqiqiy relizda `--no-audit` berilmaydi).
    key_args=""
    [ "$role" != student ] || key_args="--update-pubkey $pubkey"
    # shellcheck disable=SC2086
    rel prepare --role "$role" --version "$version" --dir "$dir" --no-audit $key_args > "$work/$role-prepare.log" 2>&1 || { tail -5 "$work/$role-prepare.log" >&2; fail "$role prepare"; }
    ok "$role prepare: MSI va manifest (verify.py bilan)"
    if [ -z "$tree" ]; then
        [ "$(json "$dir/prepare.json" commit)" = "$(git -C "$root" rev-parse HEAD)" ] || fail "$role prepare.json commit HEAD emas"
        ok "$role prepare: toza daraxt, commit HEAD (git archive dan yig'ildi)"
    fi
    [ "$role" != teacher ] || cp -R "$dir" "$work/org-release"
    mkdir "$dir/signed"
    cp "$dir/unsigned/NetSchool-$Role.msi" "$dir/signed/"
    expect nz "$role: imzosiz MSI stage da rad etiladi" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" stage --role "$role" --dir "$dir"
    test ! -e "$dir/staged" || fail "stage rad etilgach staged qoldi"
    expect 0 "$role: MSI lab imzosi" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" sign "$dir/signed/NetSchool-$Role.msi" --signer lab
    rel stage --role "$role" --dir "$dir" > "$work/$role-stage.log" 2>&1 || { tail -5 "$work/$role-stage.log" >&2; fail "$role stage"; }
    ok "$role stage: PublisherSha256 bilan Setup, check-bundle.py"
    # shellcheck disable=SC2086
    expect nz "$role: imzosiz Setup verify da rad etiladi" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" verify --role "$role" --dir "$dir" $allow
    grep -q "imzo yo'q" "$work/last.log" || fail "$role: imzosiz Setup boshqa sababdan rad etildi"
    cp "$dir/setup/NetSchool-$Role-Setup.exe" "$work/$role-unsigned-setup.exe"
    expect 0 "$role: Setup lab imzosi" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" sign "$dir/setup/NetSchool-$Role-Setup.exe" --signer lab
    # shellcheck disable=SC2086
    expect 0 "$role: imzolangan juftlik verify da 0" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" verify --role "$role" --dir "$dir" $allow
    quiet < "$work/last.log" | tail -3
    manifest="$dir/release-manifest.json"
    test -s "$manifest" || fail "$role verify release-manifest.json yozmadi"
    [ "$(json "$manifest" signer)" = lab ] && [ "$(json "$manifest" timestamped)" = true ] || fail "$role manifest: signer lab va timestamped true kutilgan"
    [ "$(json "$manifest" setupSha256)" = "$(shasum -a 256 "$dir/setup/NetSchool-$Role-Setup.exe" | cut -d ' ' -f 1)" ] || fail "$role manifest Setup xeshi"
    ok "$role verify 0: zanjir, barg izi, RFC 3161 vaqt tamg'asi, manifest (signer lab)"
    [ "$(json "$manifest" release)" = false ] || fail "$role manifest: release false kutilgan"

    # TSA zanjiri alohida ildiz: imzo CA si bilan vaqt tamg'asi tasdiqlanmaydi.
    cp -R "$dir" "$work/$role-neg"
    # shellcheck disable=SC2086
    expect nz "$role: --tsa-ca o'rniga imzo CA si berilsa verify o'tmaydi" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" verify --role "$role" --dir "$work/$role-neg" --tsa-ca "$lab/ca.pem" $allow
    why "Timestamp Server Signature verification: failed"
    test ! -e "$work/$role-neg/release-manifest.json" || fail "$role: muvaffaqiyatsiz verify eski manifestni qoldirdi"
    # Boshqa noshir imzolagan Setup.
    rel lab-ca --dir "$work/$role-lab2" > /dev/null
    cp "$work/$role-unsigned-setup.exe" "$work/$role-neg/setup/NetSchool-$Role-Setup.exe"
    expect 0 "$role: Setup boshqa sertifikat bilan imzolandi" signed "$work/$role-lab2" "$work/$role-neg/setup/NetSchool-$Role-Setup.exe"
    # shellcheck disable=SC2086
    expect nz "$role: boshqa noshirli Setup verify da rad etiladi" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" verify --role "$role" --dir "$work/$role-neg" $allow
    why "noshir izi mos kelmadi"
    rm -rf "$work/$role-neg"
    set -- --release --publisher-sha256 "$(der_sha "$lab/leaf.pem")" --ca "$lab/ca.pem" --crl "$lab/crl.pem" --tsa-ca "$lab/tsa-ca.pem" --tsa-crl "$lab/tsa-crl.pem"
    expect 2 "$role: --release --scan-allow ni rad etadi" env -u NETSCHOOL_SIGN_LAB_DIR node "$root/scripts/release-dotnet.mjs" verify --role "$role" --dir "$dir" "$@" --scan-allow x
    why "scan-allow"
    if [ -z "$tree" ]; then
        expect 1 "$role: --release auditsiz (--no-audit) prepare'ni rad etadi" env -u NETSCHOOL_SIGN_LAB_DIR node "$root/scripts/release-dotnet.mjs" verify --role "$role" --dir "$dir" "$@"
        why "NuGet auditsiz"
        # Audit darvozasi tekshirildi; qolgan darvozalar tarmoqsiz sinalishi uchun lab nusxasi auditli deb belgilanadi.
        audited "$dir"
        expect 1 "$role: --release lab imzosini rad etadi (haqiqiy zanjir)" env -u NETSCHOOL_SIGN_LAB_DIR node "$root/scripts/release-dotnet.mjs" verify --role "$role" --dir "$dir" "$@"
        why "tashkilot imzosi"
    else
        echo "SKIP $role: --release lab imzosini rad etishi (daraxt toza emas)"
        skipped=1
    fi
    expect 2 "$role: --release verify lab katalogini rad etadi" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" verify --role "$role" --dir "$dir" --release
    why "NETSCHOOL_SIGN_LAB_DIR"

    # Setup ichidagi MSI ning o'rtasidagi bitta bayt o'zgaradi.
    cp -R "$dir" "$work/$role-tampered"
    python3 - "$work/$role-tampered/setup/NetSchool-$Role-Setup.exe" <<'PY'
import sys
path = sys.argv[1]
with open(path, "r+b") as f:
    f.seek(0, 2)
    f.seek(f.tell() // 2)
    byte = f.read(1)
    f.seek(-1, 1)
    f.write(bytes([byte[0] ^ 1]))
PY
    # shellcheck disable=SC2086
    expect nz "$role: bitta bayti o'zgargan Setup verify da yiqiladi" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" verify --role "$role" --dir "$work/$role-tampered" $allow
    grep -q "osslsigncode verify rad etdi" "$work/last.log" || fail "$role: o'zgargan Setup imzo tekshiruvidan emas, boshqa sababdan yiqildi"
    rm -rf "$work/$role-tampered"
    # shellcheck disable=SC2086
    expect 0 "$role: verify qayta (manifest --release urinishlarida o'chgan)" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" verify --role "$role" --dir "$dir" $allow

    # M14: Setup ichidagi MSI va MSI jadvali.
    if [ "$role" = teacher ]; then
        expect 0 "teacher: package-scan toza paketda 0" sh "$root/scripts/migration/package-scan.sh" "$dir/setup/NetSchool-Teacher-Setup.exe" "$dir/staged/NetSchool-Teacher.msi"
        quiet < "$work/last.log" | grep fayl
        # Haqiqiy .NET bundle sarlavhasidagi bitta nom electron*.dll ga almashtirilsa topiladi.
        cp "$dir/setup/NetSchool-Teacher-Setup.exe" "$work/injected.exe"
        python3 - "$work/injected.exe" <<'PY'
import sys
path = sys.argv[1]
data = open(path, "rb").read()
old = b"Microsoft.CSharp.dll"
at = data.rfind(bytes([len(old)]) + old)
assert at > 0, "bundle yozuvi topilmadi"
new = b"electron-" + b"x" * (len(old) - 13) + b".dll"
open(path, "wb").write(data[:at + 1] + new + data[at + 1 + len(old):])
PY
        expect 1 "teacher: Setup bundle ichidagi electron*.dll topiladi" scan "$work/injected.exe"
        why "electron-"
        # Katalog: haqiqiy apphost va Go .exe toza, MSI va Setup ichi ham ochiladi.
        expect 0 "teacher: publish katalogi (apphost, Go .exe) toza" scan "$dir/payload"
        expect 0 "teacher: MSI va Setup turgan kataloglar toza" scan "$dir/staged" "$dir/setup"
        rm "$work/injected.exe"
    else
        expect 0 "student: package-scan toza paketda 0" sh "$root/scripts/migration/package-scan.sh" "$dir/setup/NetSchool-Student-Setup.exe" "$dir/staged/NetSchool-Student.msi"
        quiet < "$work/last.log" | grep fayl
        expect 0 "student: MSI va Setup turgan kataloglar toza" scan "$dir/staged" "$dir/setup"
    fi

    if [ "$role" = student ]; then
        pin=$(der_sha "$lab/leaf.pem")
        set -- --publisher-sha256 "$pin" --ca "$lab/ca.pem" --crl "$lab/crl.pem" --tsa-ca "$lab/tsa-ca.pem" --tsa-crl "$lab/tsa-crl.pem"
        expect 2 "bundle --release noshir izisiz 2" nsb node "$root/scripts/release-dotnet.mjs" bundle --role student --dir "$dir" --release
        why "publisher-sha256"
        expect 2 "bundle --release: lab verify manifesti bilan 2" nsb node "$root/scripts/release-dotnet.mjs" bundle --role student --dir "$dir" --release "$@"
        why "verify --release"
        expect 2 "bundle: lab rejimida flot kaliti yo'li 2" nsb env NETSCHOOL_UPDATE_LAB_KEY="$fake/.netschool/update-signing.key" node "$root/scripts/release-dotnet.mjs" bundle --role student --dir "$dir"
        why "flot kaliti"
        ln -s "$fake/.netschool/update-signing.key" "$work/alias.key"
        expect 2 "bundle: flot kalitiga symlink 2" nsb env NETSCHOOL_UPDATE_LAB_KEY="$work/alias.key" node "$root/scripts/release-dotnet.mjs" bundle --role student --dir "$dir"
        why "flot kaliti"
        expect 0 "student: .nsu lab kaliti bilan" nsb env NETSCHOOL_UPDATE_LAB_KEY="$work/update.key" node "$root/scripts/release-dotnet.mjs" bundle --role student --dir "$dir"
        nsu="$dir/netschool-$version.nsu"
        [ "$(head -c 9 "$nsu")" = NSUPDATE1 ] || fail ".nsu sarlavhasi"
        [ "$(json "$dir/release-manifest.json" nsuSha256)" = "$(shasum -a 256 "$nsu" | cut -d ' ' -f 1)" ] || fail "manifest nsuSha256"
        [ "$(sed -n 2p "$nsu" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).sequence)')" = "$(json "$dir/prepare.json" sequence)" ] || fail ".nsu tartib raqami prepare nikidan boshqa"
        ok "student .nsu: NSUPDATE1, nsuSha256 manifestda, tartib raqami prepare dagi"
        expect 2 "bundle: repo ichidagi kalit 2" nsb env NETSCHOOL_UPDATE_LAB_KEY="$root/update.key" node "$root/scripts/release-dotnet.mjs" bundle --role student --dir "$dir"
        why "repo ichida"
        # verify dan keyin MSI o'zgarsa imzolanmaydi.
        cp -R "$dir" "$work/student-changed"
        rm "$work/student-changed/netschool-$version.nsu"
        printf x >> "$work/student-changed/staged/NetSchool-Student.msi"
        expect nz "student: verify dan keyin o'zgargan MSI bundle da rad etiladi" nsb env NETSCHOOL_UPDATE_LAB_KEY="$work/update.key" node "$root/scripts/release-dotnet.mjs" bundle --role student --dir "$work/student-changed"
        why "o'zgargan"
        if [ -z "$tree" ]; then
            # Qo'lda yozilgan manifest va MSI o'rnida matn fayli: --release to'liq tekshiruvni o'zi qiladi.
            printf 'just text' > "$work/student-changed/staged/NetSchool-Student.msi"
            node -e 'const fs=require("fs"),c=require("crypto");const [d]=process.argv.slice(1);const h=(f)=>c.createHash("sha256").update(fs.readFileSync(d+"/"+f)).digest("hex");const p=d+"/release-manifest.json";const m=JSON.parse(fs.readFileSync(p));fs.writeFileSync(p,JSON.stringify({...m,msiSha256:h("staged/NetSchool-Student.msi"),signer:"org",release:true}))' "$work/student-changed"
            expect 1 "student: soxta manifestli matn fayli --release da imzolanmaydi" nsb node "$root/scripts/release-dotnet.mjs" bundle --role student --dir "$work/student-changed" --release "$@"
            why "imzo yo'q"
        fi
        [ -z "$(find "$work/student-changed" -name '*.nsu')" ] || fail "rad etilgan bundle .nsu qoldirdi"
        rm -rf "$work/student-changed"
    fi

    # Oflayn Windows o'rnini bosuvchi Wine: lab CA va CRL ROOT do'koniga. Setup 3 bilan tugashi mumkin (B04 cheklovi), MSI xeshi chiqishi shart.
    if [ "$role" = teacher ] && [ "${NETSCHOOL_LAB_NO_WINE:-0}" != 1 ]; then
        mkdir "$work/wine"
        cp "$lab/ca.pem" "$lab/crl.pem" "$lab/tsa-ca.pem" "$lab/tsa-crl.pem" "$work/wine/"
        cp "$dir/setup/NetSchool-Teacher-Setup.exe" "$work/wine/"
        python3 - "$work/wine" <<'PY'
import base64, hashlib, re, struct, sys
def der(path):
    return base64.b64decode(re.sub(r"-----[^-]+-----|\s", "", open(path).read()))
def entry(store, prop, data):
    blob = struct.pack("<III", prop, 1, len(data)) + data
    return f'[{store}\\{hashlib.sha1(data).hexdigest().upper()}]\n"Blob"=hex:{",".join(f"{b:02x}" for b in blob)}\n\n'
root = "HKEY_LOCAL_MACHINE\\Software\\Microsoft\\SystemCertificates\\ROOT"
with open(sys.argv[1] + "/lab.reg", "w") as out:
    out.write("Windows Registry Editor Version 5.00\n\n")
    for name in ("ca.pem", "tsa-ca.pem"):
        out.write(entry(root + "\\Certificates", 32, der(sys.argv[1] + "/" + name)))
    for name in ("crl.pem", "tsa-crl.pem"):
        out.write(entry(root + "\\CRLs", 33, der(sys.argv[1] + "/" + name)))
PY
        cat > "$work/wine/run.sh" <<'WINE'
set -u
work=$(mktemp -d)
export WINEPREFIX="$work/prefix" WINEARCH=win64 WINEDEBUG=-all WINEDLLOVERRIDES=mscoree,mshtml=
wine=/usr/lib/wine/wine64
"$wine" cmd.exe /d /c ver > /dev/null 2>&1
cp /in/lab.reg "$work/lab.reg"
"$wine" regedit /S "$("$wine" winepath -w "$work/lab.reg")" > /dev/null 2>&1
code=0
"$wine" /in/NetSchool-Teacher-Setup.exe --verify-only > "$work/out" 2> "$work/err" || code=$?
echo "wine-exit $code"
cat "$work/out" "$work/err"
WINE
        code=0
        docker run --rm --init --pull never --platform linux/amd64 --network none --cap-drop ALL --security-opt=no-new-privileges \
            -v "$work/wine:/in:ro" netschool-student-b04-wine timeout 280s xvfb-run -a sh /in/run.sh > "$work/wine.log" 2>&1 || code=$?
        [ "$code" -eq 0 ] || { tail -8 "$work/wine.log" >&2; fail "wine konteyneri kod $code"; }
        wine_code=$(sed -n 's/^wine-exit //p' "$work/wine.log")
        case $wine_code in 0|3) ;; *) tail -8 "$work/wine.log" >&2; fail "wine Setup --verify-only kodi $wine_code (0 yoki 3 kutilgan)" ;; esac
        want=$(json "$dir/release-manifest.json" msiSha256)
        grep -Fiq "MSI SHA-256: $want" "$work/wine.log" || fail "wine: ichki MSI xeshi chiqmadi"
        ok "teacher Wine --verify-only: kod $wine_code (B04 dagidek 3 bo'lishi mumkin), ichki MSI xeshi mos"
        rm -rf "$work/wine"
    fi
    rm -rf "$dir"
done

# 2. --release yo'li: nomida "NetSchool LAB" bo'lmagan bir martalik noshir (lab CA ostida, hech qayerda ishonilmaydi).
printf 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n' > "$work/leaf.ext"
throwaway() { # KATALOG [openssl x509 muddat argumentlari]
    d=$1; shift
    cp -R "$lab" "$d"
    openssl req -new -newkey rsa:3072 -nodes -keyout "$d/leaf.key" -out "$d/leaf.csr" -subj "/O=Throwaway/CN=Throwaway Publisher" 2> /dev/null
    openssl x509 -req -in "$d/leaf.csr" -CA "$d/ca.pem" -CAkey "$d/ca.key" -set_serial "0x$(openssl rand -hex 8)" -extfile "$work/leaf.ext" -out "$d/leaf.crt" "$@" 2> /dev/null
    cat "$d/leaf.crt" "$d/ca.pem" > "$d/leaf.pem"
}
if [ -d "$work/org-release" ] && [ -z "$tree" ]; then
    echo "== teacher --release (bir martalik noshir)"
    org="$work/org-release"
    throwaway "$work/org"
    pin=$(der_sha "$work/org/leaf.crt")
    set -- --ca "$lab/ca.pem" --crl "$lab/crl.pem" --tsa-ca "$lab/tsa-ca.pem" --tsa-crl "$lab/tsa-crl.pem"
    release() { env -u NETSCHOOL_SIGN_LAB_DIR node "$root/scripts/release-dotnet.mjs" verify --role teacher --dir "$@"; }
    mkdir "$org/signed"
    cp "$org/unsigned/NetSchool-Teacher.msi" "$org/signed/"
    expect 0 "teacher: MSI bir martalik noshir imzosi" signed "$work/org" "$org/signed/NetSchool-Teacher.msi"
    rel stage --role teacher --dir "$org" --publisher-sha256 "$pin" > "$work/org-stage.log" 2>&1 || { tail -5 "$work/org-stage.log" >&2; fail "org stage"; }
    expect 0 "teacher: Setup ayni noshir imzosi" signed "$work/org" "$org/setup/NetSchool-Teacher-Setup.exe"
    # Bu nusxa prepare'dan olingan (--no-audit); darvoza yuqorida sinalgan.
    audited "$org"
    expect 0 "teacher: verify --release 0" release "$org" --release --publisher-sha256 "$pin" "$@"
    m="$org/release-manifest.json"
    [ "$(json "$m" release)" = true ] && [ "$(json "$m" signer)" = org ] && [ "$(json "$m" timestamped)" = true ] &&
        [ "$(json "$m" commit)" = "$(git -C "$root" rev-parse HEAD)" ] || fail "release manifest: release, org, timestamped, HEAD kutilgan"
    expect 2 "teacher: --release noshir izisiz 2" release "$org" --release "$@"
    why "publisher-sha256"
    test ! -e "$m" || fail "rad etilgan verify manifestni qoldirdi"
    expect 1 "teacher: --release boshqa noshir izi bilan 1" release "$org" --release --publisher-sha256 "$(der_sha "$lab/leaf.pem")" "$@"
    why "noshir izi"
    expect 2 "teacher: --release --tsa-ca siz 2" release "$org" --release --publisher-sha256 "$pin" --ca "$lab/ca.pem"
    why "tsa-ca"
    expect nz "teacher: --release noto'g'ri TSA ildizi bilan o'tmaydi" release "$org" --release --publisher-sha256 "$pin" --ca "$lab/ca.pem" --crl "$lab/crl.pem" --tsa-ca "$lab/ca.pem"
    why "Timestamp Server Signature verification: failed"
    printf x > "$stray"
    expect 1 "teacher: --release untracked faylli daraxtda 1" release "$org" --release --publisher-sha256 "$pin" "$@"
    why "toza emas"
    rm -f "$stray"

    cp -R "$org" "$work/org-nots"
    osslsigncode sign -certs "$work/org/leaf.pem" -key "$work/org/leaf.key" -h sha256 -in "$org/unsigned/NetSchool-Teacher.msi" -out "$work/nots.msi" > /dev/null
    mv "$work/nots.msi" "$work/org-nots/staged/NetSchool-Teacher.msi"
    expect 1 "teacher: --release vaqt tamg'asisiz imzoni rad etadi" release "$work/org-nots" --release --publisher-sha256 "$pin" "$@"
    why "vaqt tamg'asi"

    throwaway "$work/expired" -not_before 200101000000Z -not_after 200201000000Z
    cp -R "$org" "$work/org-expired"
    old=$(der_sha "$work/expired/leaf.crt")
    cp "$org/unsigned/NetSchool-Teacher.msi" "$work/org-expired/staged/NetSchool-Teacher.msi"
    expect 0 "teacher: MSI muddati o'tgan sertifikat bilan imzolandi" signed "$work/expired" "$work/org-expired/staged/NetSchool-Teacher.msi"
    printf '{"publisherSha256":"%s"}\n' "$old" > "$work/org-expired/stage.json"
    expect 1 "teacher: --release muddati o'tgan noshir sertifikatini rad etadi" release "$work/org-expired" --release --publisher-sha256 "$old" "$@"
    why "expired"
    rm -rf "$org" "$work/org-nots" "$work/org-expired" "$work/org" "$work/expired"
else
    echo "SKIP teacher --release musbat yo'li: daraxt toza emas yoki teacher roli tanlanmagan"
    skipped=1
fi

# 3. Lab kalitlari chiqishda yo'qoladi (trap), shu yerda ham tekshiramiz.
rm -rf "$lab"
test ! -e "$lab/leaf.key" && ok "lab kalitlari o'chirildi"
echo "check-signing-lab: hammasi o'tdi${skipped:+ (--release qismi SKIP)} (mashq: fizik qabul E07.imzo emas)"
