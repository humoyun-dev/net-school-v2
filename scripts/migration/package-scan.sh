#!/bin/sh
# M14: paketda Electron/WebView2 qoldig'i bormi. MSI File jadvali, Setup.exe (.NET single-file yozuvlari va ichidagi MSI)
# va katalog (ichidagi MSI va .exe ham ochiladi) tekshiriladi.
# Sanaladi: electron*.dll|exe, nomida webview2 borlar, *.asar, chrome_*.pak va NetSchool.Watch.exe.
# Kod: 0 - toza, 1 - qoldiq bor, 2 - argument, vosita xatosi (MSI o'quvchi ishlamasa ham) yoki tekshirib bo'lmaydigan narsa (arxiv, o'qilmagan MSI,
# noma'lum qo'shimcha ma'lumotli .exe, symlink, bo'sh skan). Tekshirilmagan narsa "toza" emas.
#   package-scan.sh [--allow NOM]... [--evidence OUT --hub V --student V --teacher V [--environment lab|release] [--protocol P]] FAYL|KATALOG...
# --allow faqat lab sinovi uchun (D18 dan oldin talaba MSI da NetSchool.Watch.exe bor); --evidence bilan birga berilmaydi.
set -eu
export LC_ALL=C # UTF-8 lokalda grep noto'g'ri baytli MSI nomini tashlab yuboradi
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

refuse() { echo "package-scan: $1: tekshirib bo'lmadi ($2), toza deb hisoblanmaydi" >&2; exit 2; }
# Nomidan ko'rinadigan, lekin ochilmaydigan konteynerlar.
containers='zip|7z|cab|rar|tar|gz|tgz|xz|zst|bz2|nupkg|msix|appx|msixbundle|appxbundle|msp|msu|nsu|dmg|pkg|deb|rpm|appimage|iso'

# msitools hostda bo'lmasa, B04 retseptining tarmoqsiz konteyneridan foydalanamiz.
# O'quvchi ishlamasa har MSI "ichida hech narsa yo'q" bo'lib ko'rinadi: skandan oldin bir marta tekshiramiz.
if command -v msiinfo >/dev/null 2>&1; then
    msiinfo --version >/dev/null 2>&1 < /dev/null
else
    docker run --rm --pull never --network none netschool-teacher-pack:b04 msiinfo --version >/dev/null 2>&1 < /dev/null
fi || { echo "package-scan: MSI o'quvchi ishlamayapti (msiinfo yoki netschool-teacher-pack:b04 konteyneri), hech narsa tekshirilmadi" >&2; exit 2; }

# MSI File jadvalidagi uzun nomlar. O'qilmasa yoki bo'sh bo'lsa 1.
msi_files() {
    dir=$(CDPATH= cd "$(dirname "$1")" && pwd)
    if command -v msiinfo >/dev/null 2>&1; then
        msiinfo export "$dir/$(basename "$1")" File > "$work/table" 2>/dev/null || return 1
    else
        docker run --rm --pull never --network none -v "$dir:/in:ro" netschool-teacher-pack:b04 msiinfo export "/in/$(basename "$1")" File > "$work/table" 2>/dev/null < /dev/null || return 1
    fi
    awk -F '\t' 'NR>3 {n=split($3, p, "|"); print p[n]}' "$work/table" | grep .
}

# .exe ichidagi nomlar. $2=setup: paketning o'zi, .NET bundle va ichki MSI majburiy.
# $2=file (katalog ichida): oddiy dastur nomi bilan tekshiriladi, noma'lum qo'shimcha ma'lumoti bo'lsa 1.
exe_files() {
    rm -f "$work"/ole*.msi "$work/bundle" "$work/kind"
    python3 - "$1" "$work" <<'PY' || return 1
import mmap, os, struct, sys

path, work = sys.argv[1], sys.argv[2]
SIGNATURE = bytes.fromhex("8b1202b96a612038727b930214d7a03213f5b9e6efae3318ee3b2dce24b36aae")  # apphost bundle markeri
OLE = bytes.fromhex("d0cf11e0a1b11ae1")


def bundle(m):
    at = m.find(SIGNATURE)
    if at < 8:
        return None
    pos, = struct.unpack_from("<q", m, at - 8)
    if pos <= 0:
        return None

    def text(p):
        length = shift = 0
        while True:
            byte = m[p]
            p += 1
            length |= (byte & 0x7F) << shift
            shift += 7
            if byte < 0x80:
                break
        if p + length > len(m):
            raise ValueError("bundle sarlavhasi qisqargan")
        return m[p:p + length].decode(), p + length

    major, _, count = struct.unpack_from("<IIi", m, pos)
    if major not in (1, 2, 6) or count <= 0:
        raise ValueError("noma'lum bundle sarlavhasi")
    _, pos = text(pos + 12)
    pos += 40 if major >= 2 else 0
    names = []
    for _ in range(count):
        pos += 25 if major >= 6 else 17
        name, pos = text(pos)
        names.append(name.replace("\\", "/").rsplit("/", 1)[-1])
    return names


def opaque(m):
    """Bo'limlar, belgi jadvali va imzodan tashqari ma'lumot (NSIS, SFX va h.k.) bo'lsa ichi noma'lum."""
    if m[:2] != b"MZ":
        return True
    pe, = struct.unpack_from("<I", m, 60)
    if m[pe:pe + 4] != b"PE\0\0":
        return True
    sections, = struct.unpack_from("<H", m, pe + 6)
    symbols, count = struct.unpack_from("<II", m, pe + 12)
    optional, = struct.unpack_from("<H", m, pe + 20)
    end = max((sum(struct.unpack_from("<II", m, pe + 24 + optional + 40 * i + 16)) for i in range(sections)), default=0)
    if symbols:  # Go binary: COFF belgi va satr jadvali bo'limlardan keyin turadi.
        strings = symbols + 18 * count
        end = max(end, strings + struct.unpack_from("<I", m, strings)[0])
    magic, = struct.unpack_from("<H", m, pe + 24)
    cert, size = struct.unpack_from("<II", m, pe + 24 + (144 if magic == 0x20B else 128))
    if size:
        return cert - end > 16 or len(m) - (cert + size) > 8
    return len(m) - end > 16


kind = "plain"
if os.path.getsize(path):
    with open(path, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as m:
        names = bundle(m)
        if names is not None:
            kind = "bundle"
            with open(f"{work}/bundle", "w") as out:
                out.writelines(name + "\n" for name in names)
        elif opaque(m):
            kind = "opaque"
        pos, n = 0, 0
        while (pos := m.find(OLE, pos)) != -1:
            if n == 8:  # tekshirilmay qoladigan nomzod bo'lmasin
                kind = "opaque"
                break
            with open(f"{work}/ole{n}.msi", "wb") as out:
                out.write(m[pos:])
            n += 1
            pos += 8
with open(f"{work}/kind", "w") as out:
    out.write(kind)
PY
    msis=0
    for candidate in "$work"/ole*.msi; do
        [ -e "$candidate" ] || continue
        # Haqiqiy paketlarda OLE sarlavhasi faqat MSI ning o'zida uchraydi: o'qilmagani "yo'q" emas, tekshirilmagan.
        msi_files "$candidate" > "$work/one" || return 1
        cat "$work/one"
        msis=$((msis + 1))
        rm -f "$candidate"
    done
    case $(cat "$work/kind") in
        bundle) cat "$work/bundle"; [ "$2" != setup ] || [ "$msis" -gt 0 ] ;;
        plain) [ "$2" != setup ] ;;
        *) return 1 ;;
    esac
}

# Konteyner ichidagi nomlarni ro'yxatga qo'shadi: ochilmasa yoki ichida yana konteyner bo'lsa tekshirib bo'lmaydi.
inside() {
    "$@" > "$work/inner" < /dev/null || refuse "$2" "ichidagi fayl ro'yxati o'qilmadi"
    if grep -Eiq "\.($containers|msi)\$" "$work/inner"; then refuse "$2" "ichida yana arxiv yoki MSI bor"; fi
    cat "$work/inner" >> "$work/names"
}

lower() { printf %s "$1" | tr 'A-Z' 'a-z'; }

total=0
scanned=
for target in "$@"; do
    [ -e "$target" ] || { echo "package-scan: yo'q: $target" >&2; exit 2; }
    : > "$work/names"
    if [ -d "$target" ]; then
        # macOS find 0400/0600 katalogni xatosiz "bo'sh" deb o'qiydi: ruxsatni o'zimiz tekshiramiz.
        find -H "$target" -type d > "$work/dirs" || refuse "$target" "katalog to'liq o'qilmadi"
        while IFS= read -r d; do
            [ -r "$d" ] && [ -x "$d" ] || refuse "$d" "o'qib yoki ochib bo'lmaydigan katalog"
        done < "$work/dirs"
        find -H "$target" ! -type d > "$work/found" || refuse "$target" "katalog to'liq o'qilmadi"
        while IFS= read -r file; do
            [ -f "$file" ] && [ ! -L "$file" ] || refuse "$file" "symlink yoki maxsus fayl"
            name=${file##*/}
            printf '%s\n' "$name" >> "$work/names"
            case $(lower "$name") in
                *.msi) inside msi_files "$file" ;;
                *setup*.exe) inside exe_files "$file" setup ;; # paketning o'zi: bundle va ichki MSI shart
                *.exe) inside exe_files "$file" file ;;
                *) if printf '%s\n' "$name" | grep -Eiq "\.($containers)\$"; then refuse "$file" "arxiv yoki konteyner"; fi ;;
            esac
        done < "$work/found"
    else
        case $(lower "$target") in
            *.msi) inside msi_files "$target" ;;
            *) inside exe_files "$target" setup ;;
        esac
    fi
    [ -s "$work/names" ] || { echo "package-scan: $target ichida fayl ro'yxati topilmadi (bo'sh skan toza hisoblanmaydi)" >&2; exit 2; }
    : > "$work/hits"
    while IFS= read -r name; do
        low=$(lower "$name")
        case $low in
            electron*.dll|electron*.exe|*webview2*|*.asar|chrome_*.pak|netschool.watch.exe)
                case $allow in *" $low "*) echo "$name (ruxsat berilgan, lab)" >> "$work/allowed" ;; *) echo "$name" >> "$work/hits" ;; esac ;;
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
    SCANNED=$scanned python3 -B - "$here" "$evidence" "$environment" "$protocol" "$hub" "$student" "$teacher" "$total" <<'PY'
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
