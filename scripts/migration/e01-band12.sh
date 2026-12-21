#!/usr/bin/env bash
# E01 band 12 mashqi (lab): nsmig-e01 ichidagi PostgreSQL'dan 256 MiB dan katta haqiqiy pg_dump oqimi diskka yoziladi,
# alohida bazaga tiklanadi, restore-check.sh 0 qaytaradi. Uzilgan oqim tugash belgisiz qoladi va yakuniy nom olmaydi.
# Natija lab dalili: ~/.netschool/migration-lab/evidence (repoda emas, `passed` bo'lmaydi).
# Ishlatilishi: scripts/migration/e01-band12.sh   (docker kerak; jonli netschool loyihasiga tegmaydi)
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../.." && pwd)
project=nsmig-e01
lab=${NSMIG_LAB_DIR:-$HOME/.netschool/migration-lab}
work=$(mktemp -d "${TMPDIR:-/tmp}/nsmig-band12.XXXXXX")
compose() { "$here/nsmig-compose.sh" "$project" "$@"; }
cleanup() {
  compose down -v >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
psql() { compose exec -T postgres psql -X -q -U postgres -v ON_ERROR_STOP=1 "$@"; }
min=$((256 * 1024 * 1024))
marker='-- PostgreSQL database dump complete'

compose up -d --wait postgres >/dev/null
# 3,5 mln qator, har biri ~110 bayt matn: SQL dump 256 MiB dan oshadi (siyrak fayl emas, haqiqiy qatorlar).
psql -d netschool -c "create table e01_big as select g as id, md5(g::text) || md5((g * 7)::text) || repeat('x', 40) as payload from generate_series(1, 3500000) g" >/dev/null

part="$work/backup.sql.part"
final="$work/backup.sql"
compose exec -T postgres pg_dump -U postgres -d netschool >"$part"
size=$(wc -c <"$part" | tr -d ' ')
[ "$size" -gt "$min" ] || { echo "band12: dump $size bayt, 256 MiB dan kichik" >&2; exit 1; }
tail -c 4096 "$part" | grep -qFe "$marker" || { echo "band12: dump tugash belgisiz" >&2; exit 1; }
mv "$part" "$final"

psql -d postgres -c "create database netschool_restore owner netschool" >/dev/null
compose exec -T postgres psql -X -q -U postgres -d netschool_restore -v ON_ERROR_STOP=1 <"$final" >/dev/null
source_rows=$(psql -d netschool -At -c "select count(*) || ':' || sum(id) from e01_big")
restored_rows=$(psql -d netschool_restore -At -c "select count(*) || ':' || sum(id) from e01_big")
[ "$source_rows" = "$restored_rows" ] || { echo "band12: qatorlar farq qiladi: $source_rows != $restored_rows" >&2; exit 1; }

# restore-check.sh Docker tarmog'i orqali (postgres porti hostga ochilmagan).
secrets="$lab/compose/$project/secrets"
restore_exit=0
# env -i: lab muhitidagi PGSSLMODE/PGHOST kabilar konteynerdagi psql ga o'tib ketmasin (nsmig postgres TLS siz).
env -i PATH="$PATH" HOME="$HOME" PGPASSWORD="$(cat "$secrets/postgres_superuser_password")" RESTORE_CHECK_VERIFY_ONLY=1 \
  RESTORE_CHECK_DOCKER_NETWORK="${project}_hub" "$here/restore-check.sh" "postgresql://postgres@postgres:5432/netschool" "postgresql://postgres@postgres:5432/netschool_restore" >"$work/restore-check.out" 2>&1 || restore_exit=$?
# restore-check.sh o'zi maxfiy qiymat chiqarmaydi (faqat nomlar va sonlar): xato bo'lsa ko'rsatiladi.
[ "$restore_exit" = 0 ] || cat "$work/restore-check.out" >&2

# Uzilgan oqim: boshidan kesilgan nusxada tugash belgisi yo'q va yakuniy nom yaratilmaydi.
cut="$work/interrupted.sql.part"
compose exec -T postgres pg_dump -U postgres -d netschool 2>/dev/null | head -c 1048576 >"$cut" || true
if tail -c 4096 "$cut" | grep -qFe "$marker"; then interrupted_final=1; else interrupted_final=0; fi
[ ! -e "$work/interrupted.sql" ] || interrupted_final=1

script_sha=$(shasum -a 256 "$here/e01-band12.sh" | cut -d' ' -f1)
failures=$((restore_exit != 0 || interrupted_final != 0))
python3 - "$repo" "$size" "$source_rows" "$restore_exit" "$interrupted_final" "$script_sha" "$failures" <<'PY'
import subprocess, sys, time
sys.dont_write_bytecode = True
repo, size, rows, restore_exit, interrupted, script_sha, failures = sys.argv[1:]
sys.path.insert(0, f"{repo}/scripts/migration")
import evidence
head = subprocess.run(["git", "-C", repo, "rev-parse", "--short", "HEAD"], capture_output=True, text=True).stdout.strip()
path = evidence.write(
    evidence.lab_dir() / f"e01-band12-{time.strftime('%Y%m%dT%H%M%S')}-{head}.json",
    environment="lab",
    release={"hub": f"0.0.0+{head}", "student": "0.0.0+none", "teacher": "0.0.0+none"},
    conditions={"rehearsal": "nsmig-e01 postgres:17, real pg_dump stream"},
    protocol="results/e01-band12-lab-manual.md",
    steps=[{"id": "E01.12", "stat": "count", "unit": "ta", "value": int(failures), "limit": 0,
            "details": {"dumpBytes": int(size), "rows:sum": rows, "restoreCheckExit": int(restore_exit),
                        "interruptedGotFinalName": int(interrupted), "scriptSha256": script_sha}}],
)
print(path)
PY
echo "band12: dump=$size bayt, qatorlar=$source_rows, restore-check=$restore_exit, uzilgan nusxa yakuniy nom=$interrupted_final"
