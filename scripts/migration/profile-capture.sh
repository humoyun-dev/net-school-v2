#!/usr/bin/env bash
# F03 / K03 tekshiruvi: har shlyuzdan bir vaqtda CPU profili (Go pprof) va shu oynadagi pg_stat_statements o'sishi.
#   PROFILE_SECONDS=30 profile-capture.sh <yangi katalog> http://127.0.0.1:6061 [http://127.0.0.1:6062 ...]
# PG* muhiti bilan ulanadi: faqat o'qiydi, hisoblagichlarni nolga tushirmaydi. Talab: shared_preload_libraries=pg_stat_statements,
# kengaytma shu bazada yaratilgan, rol pg_read_all_stats ga ega. Shartlardan biri bajarilmasa 2 kodi va hech narsa qolmaydi.
# Faqat DML matnlari yoziladi: utility buyruqlari (masalan CREATE ROLE ... PASSWORD) normallashtirilmaydi.
# Natija repodan tashqarida: gateway-<i>.cpu.pprof (`go tool pprof <hub binari> <fayl>`), pg-statements.csv, capture.txt.
set -euo pipefail

die() { echo "profile-capture: $*" >&2; exit 2; }
[ "$#" -ge 2 ] || die "ishlatilishi: profile-capture.sh <yangi katalog> <pprof URL>..."
out=$1
shift
seconds=${PROFILE_SECONDS:-30}
case "$seconds" in '' | *[!0-9]*) die "PROFILE_SECONDS butun son bo'lsin" ;; esac
[ "$seconds" -ge 1 ] && [ "$seconds" -le 300 ] || die "PROFILE_SECONDS 1..300"
[ ! -e "$out" ] || die "$out mavjud: ustidan yozilmaydi"
parent=$(cd "$(dirname "$out")" 2>/dev/null && pwd -P) || die "ota katalog yo'q: $(dirname "$out")"
repo=$(cd "$(dirname "$0")/../.." && pwd -P)
case "$parent/" in "$repo"/*) die "profil repo ichiga yozilmaydi" ;; esac

umask 077
work=$(mktemp -d "${TMPDIR:-/tmp}/ns-profile.XXXXXX")
curls=()
trap 'for pid in ${curls[@]+"${curls[@]}"}; do kill "$pid" 2>/dev/null || true; done; rm -rf "$work"' EXIT
export PGOPTIONS="-c default_transaction_read_only=on"

masked=$(psql -X -A -t -q -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM pg_stat_statements WHERE query = '<insufficient privilege>'") ||
  die "pg_stat_statements o'qilmadi (shared_preload_libraries va CREATE EXTENSION kerak)"
[ "$masked" = 0 ] || die "boshqa rollarning so'rovlari yashirin ($masked): rolga pg_read_all_stats bering"

cat >"$work/statements.sql" <<'SQL'
\set ON_ERROR_STOP on
SELECT coalesce(json_agg(b), '[]') AS before FROM (
  SELECT queryid, sum(calls) AS calls, sum(total_exec_time) AS ms, sum(rows) AS rows FROM pg_stat_statements
  WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) GROUP BY queryid) b \gset
SELECT pg_sleep(:seconds) \g /dev/null
SELECT a.calls - coalesce(b.calls, 0) AS calls,
       round((a.ms - coalesce(b.ms, 0))::numeric, 3) AS total_ms,
       round(((a.ms - coalesce(b.ms, 0)) / (a.calls - coalesce(b.calls, 0)))::numeric, 3) AS mean_ms,
       a.rows - coalesce(b.rows, 0) AS rows,
       a.query
FROM (SELECT queryid, sum(calls) AS calls, sum(total_exec_time) AS ms, sum(rows) AS rows, min(query) AS query
      FROM pg_stat_statements
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND query ~* '^\s*(select|insert|update|delete|with|begin|commit|rollback)\M'
      GROUP BY queryid) a
LEFT JOIN json_to_recordset(:'before'::json) AS b(queryid bigint, calls numeric, ms float8, rows numeric) USING (queryid)
WHERE a.calls > coalesce(b.calls, 0)
ORDER BY 2 DESC
LIMIT 50;
SQL

i=0
for url in "$@"; do
  i=$((i + 1))
  curl -sfS --max-time $((seconds + 15)) -o "$work/gateway-$i.cpu.pprof" "$url/debug/pprof/profile?seconds=$seconds" &
  curls+=("$!")
done
started=$(date -u +%FT%TZ)
psql -X -q --csv -v seconds="$seconds" -f "$work/statements.sql" -o "$work/pg-statements.csv" || die "pg_stat_statements dampi olinmadi"
for index in "${!curls[@]}"; do
  wait "${curls[$index]}" || die "pprof javob bermadi: shlyuz $((index + 1)) (HUB_PPROF_ADDR yoqilganmi?)"
  [ -s "$work/gateway-$((index + 1)).cpu.pprof" ] || die "bo'sh profil: shlyuz $((index + 1))"
done
curls=()
rm "$work/statements.sql"
printf 'boshlandi: %s\nsoniya: %s\nshlyuzlar: %s\n' "$started" "$seconds" "$*" >"$work/capture.txt"
mkdir "$out"
mv "$work"/* "$out"/
echo "$out"
