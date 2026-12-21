#!/usr/bin/env bash
# Zaxira tiklashni tekshirish: <manba DSN> dan pg_dump -Fc, <bo‘sh DSN> ga pg_restore, so‘ng ikkala bazani
# restore-check.sql bilan solishtiradi (qatorlar soni, kalit min/max, kalitlar md5, FK yaxlitligi).
# Chiqish kodi: 0 mos, 1 farq bor, 2 tayyorgarlik yoki vosita xatosi.
# Zaxira diskka yozilmaydi (quvur orqali). Parol chiqarilmaydi, DSN faqat vositalarga argument bo‘ladi.
#
# RESTORE_CHECK_VERIFY_ONLY=1       tiklamaydi, ikkala bazani faqat solishtiradi (ikkinchisi tiklangan bo‘lishi kerak).
# RESTORE_CHECK_DOCKER_NETWORK=net  pg_dump/pg_restore/psql ni `docker run --network <net> postgres:17` ichida yuritadi
#                                   (masalan container:netschool-postgres-1); host vositalari server major versiyasidan eski bo‘lsa.
# RESTORE_CHECK_PG_IMAGE=image      docker rejimidagi tasvir (standart postgres:17). PGSSLROOTCERT fayl sifatida ulanadi, PGPASSWORD uzatiladi.
# stderr uzatilmaydi, faqat qat'iy xabar. Chiqishda faqat jadval/FK nomlari, sonlar va md5 xeshlar bor.
# Parolni DSN'ga yozmang (ps ko‘rsatadi): PGPASSWORD yoki ~/.pgpass ishlating.
set -euo pipefail

fail() { echo "restore-check: $1" >&2; exit "${2:-2}"; }
[ "$#" -eq 2 ] || fail "ishlatilishi: restore-check.sh <manba DSN> <bo‘sh DSN>"
src=$1 dst=$2
[ "$src" != "$dst" ] || fail "manba va nusxa bir xil baza bo‘lishi mumkin emas"
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

pg() {
  local tool=$1
  shift
  if [ -z "${RESTORE_CHECK_DOCKER_NETWORK:-}" ]; then
    command "$tool" "$@"
    return
  fi
  local ca=()
  [ -z "${PGSSLROOTCERT:-}" ] || ca=(-v "$PGSSLROOTCERT:/ca.pem:ro" -e PGSSLROOTCERT=/ca.pem)
  docker run --rm -i --network "$RESTORE_CHECK_DOCKER_NETWORK" ${ca[@]+"${ca[@]}"} \
    ${PGSSLMODE:+-e "PGSSLMODE=$PGSSLMODE"} ${PGPASSWORD:+-e PGPASSWORD} "${RESTORE_CHECK_PG_IMAGE:-postgres:17}" "$tool" "$@"
}

# Vositalarning stderr'i hech qachon uzatilmaydi: pg_restore xatosi "DETAIL: Key (...)=(...)" kabi qator mazmunini o‘z ichiga olishi mumkin.
# O‘rniga qat'iy xabar, vosita nomi va chiqish kodi beriladi.
hint="vosita versiyasi server bilan mosligini va ulanishni tekshiring (RESTORE_CHECK_DOCKER_NETWORK)"

if [ "${RESTORE_CHECK_VERIFY_ONLY:-}" != 1 ]; then
  tables=$(pg psql -X -At -v ON_ERROR_STOP=1 "$dst" -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p') and n.nspname not in ('pg_catalog','information_schema')" 2>/dev/null) \
    || fail "nusxa bazasiga ulanib bo‘lmadi (psql); $hint"
  [ "$tables" = 0 ] || fail "nusxa bazasi bo‘sh emas ($tables jadval); tiklash bekor qilindi"
  codes=0
  pg pg_dump -Fc --no-owner --no-privileges "$src" </dev/null 2>/dev/null | pg pg_restore --no-owner --no-privileges --exit-on-error -d "$dst" 2>/dev/null || codes=$?
  [ "$codes" = 0 ] || fail "tiklash yiqildi: pg_dump yoki pg_restore chiqish kodi $codes (to‘liq xato matni chiqarilmaydi); $hint"
fi

fingerprint() { pg psql -X -At -F '|' -v ON_ERROR_STOP=1 "$1" <"$here/restore-check.sql" 2>/dev/null; }
a=$(fingerprint "$src") || fail "manba bazasini o‘qib bo‘lmadi (psql chiqish kodi $?)"
b=$(fingerprint "$dst") || fail "nusxa bazasini o‘qib bo‘lmadi (psql chiqish kodi $?)"
# Tiklangan FK ham, manbadagi FK ham yetim qator bermasligi kerak (fk qatorlari "<nom>|<son>").
orphans=$(grep -c '^fk .*|[1-9][0-9]*$' <<<"$b" || true)

if [ "$a" != "$b" ] || [ "$orphans" != 0 ]; then
  echo "restore-check: FARQ BOR (manba chapda -, nusxa o‘ngda +); FK yetimlari: $orphans" >&2
  diff <(echo "$a") <(echo "$b") >&2 || true
  exit 1
fi
echo "restore-check: OK, $(grep -c '^jadval ' <<<"$a") jadval, $(grep -c '^fk ' <<<"$a") FK mos"
