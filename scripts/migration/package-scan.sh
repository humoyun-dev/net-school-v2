#!/bin/sh
# M14: paketda Electron/WebView2 qoldig'i bormi. MSI File jadvali, Setup.exe ichidagi MSI va katalog fayl nomlari tekshiriladi.
# Sanaladi: electron*.dll|exe, msedgewebview2*, *.asar, chrome_*.pak va NetSchool.Watch.exe.
# Kod: 0 - toza, 1 - qoldiq bor, 2 - argument yoki vosita xatosi (hech narsa topilmasa ham 2: bo'sh skan "toza" emas).
#   package-scan.sh [--allow NOM]... [--evidence OUT --hub V --student V --teacher V [--environment lab|release] [--protocol P]] FAYL|KATALOG...
# --allow faqat lab sinovi uchun (D18 dan oldin talaba MSI da NetSchool.Watch.exe bor); --evidence bilan birga berilmaydi.
set -eu
here=$(CDPATH= cd "$(dirname "$0")" && pwd)
allow=" "
evidence= environment=lab protocol=results/e02-package-scan-manual.md hub= student= teacher=
while [ "$#" -gt 0 ]; do
    case $1 in
        --allow) allow="$allow$(printf %s "$2" | tr 'A-Z' 'a-z') "; shift 2 ;;
        --evidence) evidence=$2; shift 2 ;;
        --environment) environment=$2; shift 2 ;;
        --protocol) protocol=$2; shift 2 ;;
        --hub) hub=$2; shift 2 ;;
        --student) student=$2; shift 2 ;;
        --teacher) teacher=$2; shift 2 ;;
        --) shift; break ;;
        -*) echo "package-scan: noma'lum argument $1" >&2; exit 2 ;;
        *) break ;;
    esac
done
[ "$#" -gt 0 ] || { echo "Foydalanish: package-scan.sh [--allow NOM] [--evidence OUT ...] FAYL|KATALOG..." >&2; exit 2; }
if [ -n "$evidence" ]; then
    [ "$allow" = " " ] || { echo "package-scan: --evidence bilan --allow berilmaydi" >&2; exit 2; }
    [ -n "$hub" ] && [ -n "$student" ] && [ -n "$teacher" ] || { echo "package-scan: --evidence uchun --hub, --student va --teacher kerak" >&2; exit 2; }
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 2' HUP INT TERM

# msitools hostda bo'lmasa, B04 retseptining tarmoqsiz konteyneridan foydalanamiz.
msi_files() {
    dir=$(CDPATH= cd "$(dirname "$1")" && pwd)
    if command -v msiinfo >/dev/null 2>&1; then
        msiinfo export "$dir/$(basename "$1")" File
    else
        docker run --rm --pull never --network none -v "$dir:/in:ro" netschool-teacher-pack:b04 msiinfo export "/in/$(basename "$1")" File
    fi 2>/dev/null | awk -F '\t' 'NR>3 {n=split($3, p, "|"); print p[n]}'
}

# Setup.exe ichiga MSI baytlari aynan joylangan: OLE sarlavhasidan boshlab har nomzod MSI sifatida sinab ko'riladi.
embedded_msi_files() {
    python3 - "$1" "$work" <<'PY'
import mmap, sys
with open(sys.argv[1], "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as m:
    pos, n = 0, 0
    while n < 8 and (pos := m.find(bytes.fromhex("d0cf11e0a1b11ae1"), pos)) != -1:
        open(f"{sys.argv[2]}/ole{n}.msi", "wb").write(m[pos:])
        n += 1
        pos += 8
PY
    for candidate in "$work"/ole*.msi; do
        [ -e "$candidate" ] || continue
        names=$(msi_files "$candidate" || true)
        rm -f "$candidate"
        if [ -n "$names" ]; then printf '%s\n' "$names"; return 0; fi
    done
    return 1
}

total=0
scanned=
for target in "$@"; do
    [ -e "$target" ] || { echo "package-scan: yo'q: $target" >&2; exit 2; }
    if [ -d "$target" ]; then
        find "$target" -type f | awk -F/ '{print $NF}' > "$work/names"
    else
        case $target in
            *.msi|*.MSI) msi_files "$target" > "$work/names" || true ;;
            *) embedded_msi_files "$target" > "$work/names" || true ;;
        esac
    fi
    [ -s "$work/names" ] || { echo "package-scan: $target ichida fayl ro'yxati topilmadi (bo'sh skan toza hisoblanmaydi)" >&2; exit 2; }
    : > "$work/hits"
    while IFS= read -r name; do
        lower=$(printf %s "$name" | tr 'A-Z' 'a-z')
        case $lower in
            electron*.dll|electron*.exe|msedgewebview2*|*.asar|chrome_*.pak|netschool.watch.exe)
                case $allow in *" $lower "*) echo "$name (ruxsat berilgan, lab)" >> "$work/allowed" ;; *) echo "$name" >> "$work/hits" ;; esac ;;
        esac
    done < "$work/names"
    count=$(wc -l < "$work/hits" | tr -d ' ')
    echo "package-scan: $target: $(wc -l < "$work/names" | tr -d ' ') fayl, $count qoldiq"
    sed 's/^/  /' "$work/hits"
    total=$((total + count))
    scanned="$scanned$(basename "$target")
"
done
[ ! -s "$work/allowed" ] || sed 's/^/package-scan: /' "$work/allowed" >&2

if [ -n "$evidence" ]; then
    SCANNED=$scanned python3 - "$here" "$evidence" "$environment" "$protocol" "$hub" "$student" "$teacher" "$total" <<'PY'
import os, sys
sys.path.insert(0, sys.argv[1])
import evidence
_, _, out, env, protocol, hub, student, teacher, total = sys.argv
evidence.write(out, environment=env, release={"hub": hub, "student": student, "teacher": teacher},
               conditions={"scanned": [s for s in os.environ["SCANNED"].splitlines() if s]}, protocol=protocol,
               steps=[{"id": "M14", "stat": "count", "value": int(total), "limit": 0, "unit": "ta"}])
print(f"package-scan: dalil yozildi: {out}")
PY
fi
[ "$total" -eq 0 ]
