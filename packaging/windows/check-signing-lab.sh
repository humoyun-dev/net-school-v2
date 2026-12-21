#!/bin/sh
# E02 imzolash quvurining lab sinovi (Mac/Linux, tarmoqsiz Docker). Tashkilot sertifikati ishlatilmaydi:
# vaqtinchalik "NetSchool LAB — not for release" CA, kalitlar repodan tashqarida va chiqishda o'chiriladi.
# Bu mashq: natija hech qachon fizik Windows qabuli (E07.imzo) o'rnini bosmaydi.
#   sh packaging/windows/check-signing-lab.sh        (NETSCHOOL_LAB_ROLES="teacher" bilan bitta rol; NETSCHOOL_LAB_NO_WINE=1 Wine'siz)
# Kerak: node, docker (netschool-student-b04-sdk, netschool-teacher-pack:b04, netschool-student-b04-wine), osslsigncode, openssl, python3.
set -eu
root=$(CDPATH= cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
cleanup() { rm -rf "$work"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
lab="$work/lab"
roles=${NETSCHOOL_LAB_ROLES:-"teacher student"}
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
json() { node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1]));process.stdout.write(String(m[process.argv[2]]))' "$1" "$2"; }

# 1. Lab CA va rad etishlar.
rel lab-ca --dir "$lab" > /dev/null
for f in ca.pem ca.key leaf.pem leaf.key tsa.pem tsa.key crl.pem; do test -s "$lab/$f" || fail "lab CA fayli yo'q: $f"; done
test -z "$(find "$lab" -type f -perm -077)" || fail "lab kalitlari 0600 emas"
openssl x509 -in "$lab/ca.pem" -noout -subject | grep -q "NetSchool LAB" || fail "lab CA nomi"
ok "lab-ca: CA, barg, TSA, CRL; kalitlar 0600"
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
for name in msedgewebview2loader.dll app.asar chrome_100_percent.pak; do
    touch "$work/scan/$name"
    expect 1 "package-scan $name da 1" sh "$root/scripts/migration/package-scan.sh" "$work/scan"
    rm "$work/scan/$name"
done
# M14 dalili: lab muhiti har doim partial va results/ dan tashqarida yoziladi.
expect 0 "package-scan --evidence lab dalilini yozadi" env NETSCHOOL_LAB_EVIDENCE="$work/evidence" sh "$root/scripts/migration/package-scan.sh" --evidence "$work/evidence/m14.json" --hub 1.0.0 --student 0.9.0 --teacher 0.9.0 "$work/scan"
grep -q '"status": "partial"' "$work/evidence/m14.json" && grep -q '"environment": "lab"' "$work/evidence/m14.json" || fail "M14 lab dalili partial emas"
expect 2 "package-scan --evidence --allow bilan rad etiladi" sh "$root/scripts/migration/package-scan.sh" --allow x --evidence "$work/evidence/m14b.json" --hub 1 --student 1 --teacher 1 "$work/scan"
mkdir "$work/empty"
expect 2 "package-scan bo'sh katalogni toza deb hisoblamaydi" sh "$root/scripts/migration/package-scan.sh" "$work/empty"

version=0.9.0
for role in $roles; do
    Role=$(printf %s "$role" | awk '{print toupper(substr($0,1,1)) substr($0,2)}')
    dir="$work/$role"
    allow=""
    [ "$role" = student ] && allow="--scan-allow NetSchool.Watch.exe"
    echo "== $role"
    rel prepare --role "$role" --version "$version" --dir "$dir" > "$work/$role-prepare.log" 2>&1 || { tail -5 "$work/$role-prepare.log" >&2; fail "$role prepare"; }
    ok "$role prepare: MSI va manifest (verify.py bilan)"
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
    expect 0 "$role: Setup lab imzosi" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" sign "$dir/setup/NetSchool-$Role-Setup.exe" --signer lab
    # shellcheck disable=SC2086
    expect 0 "$role: imzolangan juftlik verify da 0" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" verify --role "$role" --dir "$dir" $allow
    quiet < "$work/last.log" | tail -3
    manifest="$dir/release-manifest.json"
    test -s "$manifest" || fail "$role verify release-manifest.json yozmadi"
    [ "$(json "$manifest" signer)" = lab ] && [ "$(json "$manifest" timestamped)" = true ] || fail "$role manifest: signer lab va timestamped true kutilgan"
    [ "$(json "$manifest" setupSha256)" = "$(shasum -a 256 "$dir/setup/NetSchool-$Role-Setup.exe" | cut -d ' ' -f 1)" ] || fail "$role manifest Setup xeshi"
    ok "$role verify 0: zanjir, barg izi, RFC 3161 vaqt tamg'asi, manifest (signer lab)"
    expect 2 "$role: --release lab imzoli reliz uchun verify ni ruxsat etmaydi (--scan-allow bilan)" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" verify --role "$role" --dir "$dir" --release --scan-allow x
    expect nz "$role: --release verify lab imzosini rad etadi" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" verify --role "$role" --dir "$dir" --release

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

    # M14: Setup ichidagi MSI va MSI jadvali.
    if [ "$role" = teacher ]; then
        expect 0 "teacher: package-scan toza paketda 0" sh "$root/scripts/migration/package-scan.sh" "$dir/setup/NetSchool-Teacher-Setup.exe" "$dir/staged/NetSchool-Teacher.msi"
    else
        # D18 (Watch'siz MSI) bu daraxtda yo'q: yagona kutilgan qoldiq NetSchool.Watch.exe.
        expect 1 "student: package-scan hozircha faqat NetSchool.Watch.exe ni topadi" sh "$root/scripts/migration/package-scan.sh" "$dir/staged/NetSchool-Student.msi"
        [ "$(grep -c '^  ' "$work/last.log")" -eq 1 ] && grep -q '^  NetSchool.Watch.exe$' "$work/last.log" || fail "student: kutilgan yagona qoldiq NetSchool.Watch.exe"
        expect nz "student: --scan-allow siz verify Watch.exe da yiqiladi" env NETSCHOOL_SIGN_LAB_DIR="$lab" node "$root/scripts/release-dotnet.mjs" verify --role student --dir "$dir"
    fi

    if [ "$role" = student ]; then
        expect 2 "bundle: kalitsiz (--release, ~/.netschool yo'q) 2" env HOME="$work/nohome" node "$root/scripts/release-dotnet.mjs" bundle --role student --dir "$dir" --release
        openssl genpkey -algorithm ed25519 -out "$work/update.key" 2> /dev/null
        chmod 600 "$work/update.key"
        expect 0 "student: .nsu lab kaliti bilan" env NETSCHOOL_UPDATE_LAB_KEY="$work/update.key" node "$root/scripts/release-dotnet.mjs" bundle --role student --dir "$dir"
        nsu="$dir/netschool-$version.nsu"
        [ "$(head -c 9 "$nsu")" = NSUPDATE1 ] || fail ".nsu sarlavhasi"
        [ "$(json "$dir/release-manifest.json" nsuSha256)" = "$(shasum -a 256 "$nsu" | cut -d ' ' -f 1)" ] || fail "manifest nsuSha256"
        ok "student .nsu: NSUPDATE1, nsuSha256 manifestda"
        expect 2 "bundle: repo ichidagi kalit 2" env NETSCHOOL_UPDATE_LAB_KEY="$root/update.key" node "$root/scripts/release-dotnet.mjs" bundle --role student --dir "$dir"
    fi

    # Oflayn Windows o'rnini bosuvchi Wine: lab CA va CRL ROOT do'koniga. Setup 3 bilan tugashi mumkin (B04 cheklovi), MSI xeshi chiqishi shart.
    if [ "$role" = teacher ] && [ "${NETSCHOOL_LAB_NO_WINE:-0}" != 1 ]; then
        mkdir "$work/wine"
        cp "$lab/ca.pem" "$lab/crl.pem" "$work/wine/"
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
    out.write(entry(root + "\\Certificates", 32, der(sys.argv[1] + "/ca.pem")))
    out.write(entry(root + "\\CRLs", 33, der(sys.argv[1] + "/crl.pem")))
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

# 2. Lab kalitlari chiqishda yo'qoladi (trap), shu yerda ham tekshiramiz.
rm -rf "$lab"
test ! -e "$lab/leaf.key" && ok "lab kalitlari o'chirildi"
echo "check-signing-lab: hammasi o'tdi (mashq: fizik qabul E07.imzo emas)"
