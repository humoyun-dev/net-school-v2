#!/usr/bin/env bash
# E03: tiklangan ma’lumot va saqlangan fayllar Go hubga ko‘chishda yo‘qolmaganini tekshiradi (M18 = lostRows + lostFiles).
#
#   data-check.sh <manba DSN> <bo‘sh DSN> <manba fayllar ildizi> <nishon fayllar ildizi> --out <json> [--environment lab|staging]
#                 [--hub V --student V --teacher V --protocol results/X-manual.md --host ID]   (staging uchun majburiy)
#
# Ketma-ketlik: restore-check.sh (manba → bo‘sh nishon), `netschool-admin migrate` (faqat nishon), keyin `public` dagi har jadval
# (qatorlar soni, kalitlar md5, manba ustunlari bo‘yicha mazmun md5, FK) va fayllar (file-check.sql: hajm va SHA-256).
# Fayllar ildizida packages/, files/ va recordings/ papkalari bo‘ladi (hubdagi /var/lib/netschool kabi).
# Chiqish kodi: 0 yo‘qotish yo‘q, 1 farq bor, 2 tayyorgarlik yoki vosita xatosi (hech narsa isbotlanmagan).
#
# Manba faqat o‘qiladi (pg_dump va READ ONLY tranzaksiya), fayllar faqat o‘qiladi. Nishon bazasi bo‘sh bo‘lmasa rad etiladi.
# Chiqishda faqat jadval va FK nomlari, sonlar va fayl kalitlari (ID yoki SHA-256) bor. Qator mazmuni, fayl nomi, parol va DSN
# chiqmaydi: psql va netschool-admin stderr’i uzatilmaydi.
#
# DATA_CHECK_VERIFY_ONLY=1   tiklamaydi va migratsiya qilmaydi; avval ko‘chirilgan nishonni qayta solishtiradi (faqat lab).
# DATA_CHECK_ADMIN="..."     netschool-admin buyrug‘i (standart: PATH dagi netschool-admin). DATABASE_URL muhitda beriladi,
#                            so‘zlar bo‘shliq bo‘yicha bo‘linadi (masalan `docker run ... -e DATABASE_URL ... netschool-admin`).
# HUB_MIGRATIONS_DIR         migratsiyalar papkasi (standart: apps/api/drizzle).
# RESTORE_CHECK_*, PG*       restore-check.sh bilan bir xil. Parolli DSN rad etiladi: parol PGPASSWORD muhit o‘zgaruvchisida beriladi.
set -euo pipefail
umask 077

fail() { echo "data-check: $1" >&2; exit "${2:-2}"; }
usage="ishlatilishi: data-check.sh <manba DSN> <bo‘sh DSN> <manba fayllar ildizi> <nishon fayllar ildizi> --out <json> [--environment lab|staging] [--hub V --student V --teacher V --protocol results/X-manual.md --host ID]"
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=pg-tool.sh
source "$here/pg-tool.sh"

positional=()
out='' environment=lab hub='' student='' teacher='' protocol='' host=''
while [ "$#" -gt 0 ]; do
  case $1 in
    --out | --environment | --hub | --student | --teacher | --protocol | --host)
      [ "$#" -ge 2 ] || fail "$usage"
      printf -v "${1#--}" '%s' "$2"
      shift 2
      ;;
    -*) fail "$usage" ;;
    *)
      positional+=("$1")
      shift
      ;;
  esac
done
[ "${#positional[@]}" -eq 4 ] && [ -n "$out" ] || fail "$usage"
src=${positional[0]} dst=${positional[1]} src_root=${positional[2]} dst_root=${positional[3]}
# DSN psql, pg_dump va docker buyruq qatoriga tushadi (`ps` ko‘radi): parolli DSN hech biri ishga tushmasdan rad etiladi.
userinfo='://[^@]*:[^@]*@'
[[ ! $src =~ $userinfo && $src != *password* ]] || fail "manba DSN’da parol bor: DSN’dan olib tashlang va PGPASSWORD bilan bering"
[[ ! $dst =~ $userinfo && $dst != *password* ]] || fail "nishon DSN’da parol bor: DSN’dan olib tashlang va PGPASSWORD bilan bering"

case $environment in
  lab)
    hub=${hub:-0.0.0+lab} student=${student:-0.0.0+none} teacher=${teacher:-0.0.0+none}
    protocol=${protocol:-results/e03-data-lab-manual.md}
    ;;
  staging)
    [ -n "$hub" ] && [ -n "$student" ] && [ -n "$teacher" ] && [ -n "$protocol" ] && [ -n "$host" ] \
      || fail "staging uchun --hub, --student, --teacher, --protocol va --host kerak"
    # Solishtirish rejimi tiklash va migratsiyani o‘tkazib yuboradi: undan `passed` M18 yozilmaydi.
    [ "${DATA_CHECK_VERIFY_ONLY:-}" != 1 ] || fail "staging dalili DATA_CHECK_VERIFY_ONLY=1 bilan yozilmaydi: to‘liq yurgizing"
    ;;
  *) fail "--environment faqat lab yoki staging" ;;
esac
[ ! -e "$out" ] || fail "dalil fayli allaqachon bor, ustidan yozilmaydi: $out"
# Xabarda yo‘l emas, argument nomi: argumentlar almashib ketsa DSN chiqib qolmasin.
for sub in packages files recordings; do
  [ -d "$src_root/$sub" ] || fail "manba fayllar ildizida $sub papkasi yo‘q"
  [ -d "$dst_root/$sub" ] || fail "nishon fayllar ildizida $sub papkasi yo‘q"
  [ ! "$src_root/$sub" -ef "$dst_root/$sub" ] || fail "manba va nishonning $sub papkasi bir xil papka"
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Fayllarni solishtirish va dalil (netschool-evidence/1). `preflight` uzoq yurishdan oldin dalil sozlamalarini tekshiradi.
report() {
  python3 -I -B - "$here" "$@" <<'PY'
import hashlib, os, re, sys, tempfile

here, command, out, environment, hub, student, teacher, protocol, host, *rest = sys.argv[1:]
sys.path.insert(0, here)
import evidence

SUBDIRS = ("packages", "files", "recordings")
UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
KEY = re.compile(rf"(?:files|recordings)/{UUID}|packages/[0-9a-f]{{64}}\.(?:msi|deb|rpm|pkg)"
                 r"|files/wallpapers/[0-9a-f]{64}\.(?:png|jpg)")


def write(path, value, expected, details):
    return evidence.write(
        path, environment=environment, release={"hub": hub, "student": student, "teacher": teacher},
        conditions={"hosts": [host]} if host else {}, protocol=protocol,
        steps=[{"id": "M18", "stat": "count", "value": value, "limit": 0, "unit": "ta", "expected": expected,
                "observed": max(expected - value, 0), "details": details}])


def fingerprint(path):
    tables, content, fks = {}, {}, {}
    for line in complete(path):
        name, *values = line.split("|")
        if name.startswith("jadval public."):
            tables[name[len("jadval public."):]] = values
        elif name.startswith("mazmun public."):
            content[name[len("mazmun public."):]] = values
        elif name.startswith("fk "):
            fks[name[len("fk "):]] = int(values[0])
    return tables, content, fks


def state(path, size, sha):
    """None — fayl bor, hajmi va SHA-256 si mos; aks holda sabab."""
    if not os.path.isfile(path):
        return "yo‘q"
    if os.path.getsize(path) != size:
        return "hajmi boshqa"
    digest = hashlib.sha256()
    with open(path, "rb") as data:
        for chunk in iter(lambda: data.read(1 << 20), b""):
            digest.update(chunk)
    return None if digest.hexdigest() == sha else "SHA-256 boshqa"


def complete(path):
    """psql chiqishining qatorlari; oxirgi `tamom` bo‘lmasa oqim kesilgan, solishtirib bo‘lmaydi."""
    with open(path, encoding="utf-8") as data:
        lines = data.read().splitlines()
    if not lines or lines[-1] != "tamom":
        raise ValueError("psql chiqishi to‘liq emas")
    return lines[:-1]


def unreadable(error):
    raise error


def compare(work, src_root, dst_root, verify_only):
    src, src_content, src_fks = fingerprint(os.path.join(work, "src.txt"))
    dst, dst_content, dst_fks = fingerprint(os.path.join(work, "dst.txt"))
    rows = sum(int(v[0]) for v in src.values())
    if not rows:
        raise ValueError("manba bazasida solishtiriladigan qator yo‘q")

    # shortcut: lostRows pastki chegara (son farqi, farqli jadvalga kamida 1), aniq ID ro‘yxati kerak bo‘lsa kalitlar solishtiriladi.
    lost_rows = 0
    for table in sorted(set(src) | set(dst)):
        before = int(src[table][0]) if table in src else 0
        after = int(dst[table][0]) if table in dst else 0
        if table not in src:
            lost = after  # Yangi migratsiya jadvali: bo‘sh bo‘lishi shart.
        elif table not in dst:
            lost = max(before, 1)
        elif src[table] != dst[table] or src_content[table] != dst_content.get(table):
            lost = max(before - after, 1)
        else:
            lost = 0
        print(f"jadval {table}: manba {before if table in src else '-'}, nishon {after if table in dst else '-'}"
              f"{' FARQ' if lost else ''}")
        if lost:
            print(f"data-check: FARQ: {table} jadvali mos emas", file=sys.stderr)
        lost_rows += lost
    for name in sorted(set(src_fks) | set(dst_fks)):
        if name not in dst_fks or dst_fks[name] or src_fks.get(name):
            print(f"data-check: FARQ: fk {name} {'nishonda yo‘q' if name not in dst_fks else 'yetim qator beradi'}",
                  file=sys.stderr)
            lost_rows += 1

    known, checked, lost_files, pending, invalid = set(), set(), set(), 0, 0
    for ref in sorted(set(complete(os.path.join(work, "refs.txt")))):
        parts = ref.split("|")
        if len(parts) != 4 or not KEY.fullmatch(parts[0]) or not re.fullmatch(r"[0-9a-f]{64}", parts[2]):
            invalid += 1  # Qiymat chiqarilmaydi: u qator mazmuni.
            continue
        key, size, sha, mode = parts
        known.add(key)
        if mode == "pending":
            pending += 1
            continue
        before, after = os.path.join(src_root, key), os.path.join(dst_root, key)
        if mode == "deleting" and not os.path.lexists(before):
            continue
        checked.add(key)
        reasons = [f"{side} {reason}" for side, reason in
                   (("manbada", state(before, int(size), sha)), ("nishonda", state(after, int(size), sha))) if reason]
        if not reasons and os.path.samefile(before, after):
            reasons = ["nishon manbaning o‘ziga ishora qiladi"]
        if reasons:
            lost_files.add(key)
            print(f"data-check: FARQ: {key}: {', '.join(reasons)}", file=sys.stderr)
    if invalid:
        print(f"data-check: FARQ: {invalid} ta qatorda yaroqsiz fayl kaliti yoki SHA-256", file=sys.stderr)

    orphans = set()
    for root in (src_root, dst_root):
        for sub in SUBDIRS:
            for folder, _, names in os.walk(os.path.join(root, sub), onerror=unreadable):
                for name in names:
                    key = os.path.relpath(os.path.join(folder, name), root)
                    if name != ".netschool-archive" and not name.startswith(".upload-") and key not in known:
                        orphans.add(key)

    files = len(checked) + invalid
    missing = len(lost_files) + invalid
    value = lost_rows + missing
    details = {"tables": len(set(src) | set(dst)), "rows": rows, "files": files, "lostRows": lost_rows,
               "lostFiles": missing, "orphans": len(orphans), "pendingFiles": pending, "verifyOnly": verify_only}
    path = write(out, value, rows + files, details)
    print(f"data-check: {'FARQ BOR' if value else 'OK'}: {details['tables']} jadval, {rows} qator, {files} fayl; "
          f"yo‘qolgan qator {lost_rows}, fayl {missing}, yetim {len(orphans)}")
    print(f"data-check: dalil {path}")
    return 1 if value else 0


try:
    if command == "preflight":
        if environment == "lab":
            if os.path.realpath(os.path.dirname(os.path.abspath(out))) != os.path.realpath(evidence.lab_dir()):
                raise ValueError(f"lab dalili faqat {evidence.lab_dir()} ichiga yoziladi")
        else:
            with tempfile.TemporaryDirectory() as folder:
                write(os.path.join(folder, "preflight.json"), 0, 1, {})
        sys.exit(0)
    sys.exit(compare(rest[0], rest[1], rest[2], rest[3] == "1"))
except (ValueError, OSError) as error:
    print(f"data-check: {error}", file=sys.stderr)
    sys.exit(2)
except Exception as error:  # Iz (traceback) qiymatlarni ko‘rsatishi mumkin.
    print(f"data-check: kutilmagan xato ({type(error).__name__})", file=sys.stderr)
    sys.exit(2)
PY
}
meta=("$out" "$environment" "$hub" "$student" "$teacher" "$protocol" "$host")
report preflight "${meta[@]}" || exit 2

query() { pg psql -X -q -At -F '|' -v ON_ERROR_STOP=1 "$1" 2>/dev/null; }

# Ikki DSN bitta bazani boshqacha yozishi mumkin (localhost/127.0.0.1): server va baza identifikatori solishtiriladi.
identity="select pg_postmaster_start_time(), (select oid from pg_database where datname = current_database())"
src_id=$(query "$src" <<<"$identity") || fail "manba bazasiga ulanib bo‘lmadi"
dst_id=$(query "$dst" <<<"$identity") || fail "nishon bazasiga ulanib bo‘lmadi"
[ "$src_id" != "$dst_id" ] || fail "manba va nishon bir xil baza"
tables=$(query "$src" <<<"select count(*) from pg_tables where schemaname = 'public'") || fail "manba bazasini o‘qib bo‘lmadi"
[ "$tables" != 0 ] || fail "manba bazasida jadval yo‘q"

migrations=${HUB_MIGRATIONS_DIR:-$here/../../apps/api/drizzle}
# Meros muhit restore-check’ning bo‘sh nishon himoyasini chetlab o‘tmasin.
unset RESTORE_CHECK_VERIFY_ONLY
if [ "${DATA_CHECK_VERIFY_ONLY:-}" != 1 ]; then
  rc=0
  bash "$here/restore-check.sh" "$src" "$dst" || rc=$?
  [ "$rc" != 1 ] || fail "tiklangan nusxa manbadan farq qiladi; migratsiya boshlanmadi" 1
  [ "$rc" = 0 ] || fail "restore-check yiqildi (kod $rc); migratsiya boshlanmadi"
  read -r -a admin <<<"${DATA_CHECK_ADMIN:-netschool-admin}"
  # DSN argumentda emas, muhitda; meros DATABASE_URL_FILE boshqa (jonli) bazani ko‘rsatmasin.
  (
    unset DATABASE_URL_FILE
    export DATABASE_URL="$dst" HUB_MIGRATIONS_DIR="$migrations"
    "${admin[@]}" migrate
  ) >/dev/null 2>&1 || fail "netschool-admin migrate yiqildi (DATA_CHECK_ADMIN va HUB_MIGRATIONS_DIR ni tekshiring)"
fi
# Aynan shu nishon to‘liq migratsiya qilinganini tekshiradi (buyruq boshqa bazaga ketgan bo‘lsa ham).
known=$(python3 -I -c 'import json, sys; print(len(json.load(open(sys.argv[1]))["entries"]))' "$migrations/meta/_journal.json") \
  || fail "migratsiya jurnali o‘qilmadi (HUB_MIGRATIONS_DIR)"
applied=$(query "$dst" <<<'select count(*) from drizzle.__drizzle_migrations') || fail "nishonda migratsiya jurnali yo‘q"
[ "$applied" -ge "$known" ] || fail "nishon to‘liq migratsiya qilinmagan ($applied/$known)"

# Mazmun xeshi so‘rovlari manba ustunlaridan yasaladi, shuning uchun yangi ustun farq bermaydi, yo‘qolgan ustun xato beradi.
query "$src" >"$work/content.sql" <<'SQL' || fail "manba bazasini o‘qib bo‘lmadi"
SELECT format(
  $q$SELECT %L, count(*), md5(coalesce(string_agg(h, '' ORDER BY h COLLATE "C"), '')) FROM (SELECT md5(ROW(%s)::text) AS h FROM public.%I t) s;$q$,
  'mazmun public.' || c.relname,
  (SELECT string_agg(format('t.%I', a.attname), ', ' ORDER BY a.attname COLLATE "C")
     FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
  c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
ORDER BY c.relname;
SQL

# Bitta READ ONLY snapshot; matn ko‘rinishi ikki serverda bir xil bo‘lsin. Oxirgi `tamom` qatori chiqish kesilmaganini ko‘rsatadi.
snapshot() {
  echo "SET timezone = 'UTC'; SET datestyle = 'ISO, YMD'; SET intervalstyle = 'postgres'; SET bytea_output = 'hex'; SET extra_float_digits = 1;"
  echo 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;'
  cat "$@"
  echo "SELECT 'tamom';"
  echo 'COMMIT;'
}
snapshot "$here/restore-check.sql" "$work/content.sql" | query "$src" >"$work/src.txt" || fail "manba bazasini o‘qib bo‘lmadi"
snapshot "$here/restore-check.sql" "$work/content.sql" | query "$dst" >"$work/dst.txt" \
  || fail "nishon bazasini o‘qib bo‘lmadi (manba jadvali yoki ustuni yo‘q bo‘lishi mumkin)"
snapshot "$here/file-check.sql" | query "$src" >"$work/refs.txt" || fail "manba bazasidagi fayl qatorlarini o‘qib bo‘lmadi"

report compare "${meta[@]}" "$work" "$src_root" "$dst_root" "${DATA_CHECK_VERIFY_ONLY:-0}"
