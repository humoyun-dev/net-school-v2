#!/bin/sh
# Shu kompyuterdagi eski JS (NestJS) hubni Go hubga almashtiradi. Yangi repo nusxasida yurgiziladi:
#   ./upgrade-from-js.sh [eski repo papkasi, standart ~/net-school]
# Ikkala hub bitta compose loyihasi: baza, MeshCentral, fayllar, parollar va sertifikat o'sha-o'zi qoladi, shuning uchun kompyuterlar qayta
# ulanmaydi. `init.sh` bu yerda yurgizilmaydi: u yangi parollar yaratadi, eski baza esa ularni qabul qilmaydi. Hech narsa o'chirilmaydi.
set -eu
unset COMPOSE_FILE COMPOSE_PROJECT_NAME
cd "$(dirname "$0")"
new=$PWD old=${1:-$HOME/net-school}/infra/compose
die() { echo "TO'XTADI: $*" >&2; exit 1; }
o() { (cd "$old" && docker compose "$@" < /dev/null); }
sql() { o exec -T postgres psql -U postgres -d netschool -Atc "$1"; }

[ -e "$old/.env" ] && [ -e "$old/secrets/netschool_db_password" ] || die "eski hub topilmadi ($old). Papkasini yozing: $0 <papka>"
[ "$(cd "$old" && pwd)" != "$new" ] || die "bu eski hubning o'z papkasi, yangi nusxadan yurgizing"
[ -e "$old/secrets/hub-ca.pem" ] && command -v curl > /dev/null || die "$old/secrets/hub-ca.pem yoki curl yo'q"
docker info > /dev/null 2>&1 || die "Docker ishlamayapti. Docker Desktop'ni oching, bir daqiqa kuting va qaytaring"
# .env dagi qo'shimcha compose fayllari yangi nusxada ham bo'lishi kerak.
files=$(sed -n 's/^COMPOSE_FILE=//p' "$old/.env")
[ -n "$files" ] || files=compose.yaml:compose.poc.yaml$(grep -Eq '^LIVEKIT_NODE_IP=.' "$old/.env" && echo :compose.media.yaml || :)
for f in $(echo "$files" | tr ':' ' '); do [ -e "$f" ] || die "$old/$f yangi nusxada yo'q"; done
case ":$files:" in *:compose.go.yaml:*) ;; *) files=$files:compose.go.yaml ;; esac

o up -d --wait postgres > /dev/null 2>&1 || die "eski hubning bazasi ishga tushmadi: cd $old && docker compose logs postgres"
o exec -T postgres sh -c 'PGPASSWORD=$(cat /run/secrets/netschool_db_password) psql -h postgres -U netschool -d netschool -Atc "select 1"' > /dev/null 2>&1 ||
  die "eski papkadagi parol bazaga mos emas"
echo "Eski hub: $(sed -n 's/^PUBLIC_ORIGIN=//p' "$old/.env")"
sql "select 'Foydalanuvchilar: '||(select count(*) from users)||', xonalar: '||(select count(*) from rooms)||', kompyuterlar: '||(select count(*) from devices where retired_at is null)||', ochiq darslar: '||(select count(*) from lessons where ended_at is null)"
echo "Hammasi saqlanadi va yangi Go hubga o'tadi. Almashish paytida hub 1-2 daqiqa ishlamaydi."
printf "Davom etaymi? (ha/yo'q): "
read -r answer
case $answer in [Hh][Aa]) ;; *) echo "Hech narsa o'zgartirilmadi."; exit 0 ;; esac

# Eski avtomatik yangilash JS hubni qaytarib qo'yardi.
if systemctl is-enabled --quiet netschool-auto-update.timer 2> /dev/null; then
  echo "Eski avtomatik yangilash o'chiriladi (Ubuntu paroli so'raladi)"
  sudo systemctl disable --now netschool-auto-update.timer
fi
! crontab -l 2> /dev/null | grep -v '^ *#' | grep -q auto-update || die "crontab'da eski avtomatik yangilash bor, avval uni olib tashlang: crontab -e"

backup=$HOME/netschool-zaxira-$(date +%Y%m%d%H%M%S)
mkdir -m 700 "$backup"
echo "[1/4] Sozlama va parollar ko'chirilmoqda"
if [ -e .env ] || [ -e secrets ]; then
  # Shu yerda init.sh yurgizilgan bo'lsa uning parollari eski bazaga yaramaydi. Skript qayta yurgizilganda ham shu yo'l.
  mkdir "$backup/yangi-papkada-turgan"
  for f in .env secrets; do [ ! -e "$f" ] || mv "$f" "$backup/yangi-papkada-turgan/"; done
fi
cp -Rp "$old/secrets" secrets
# JS hub yozuvni doim yoqiq tutardi; Go hubda alohida yoqiladi (imtihon va dars yozuvi).
(umask 077 && { grep -vE '^(COMPOSE_FILE|RECORDINGS_ENABLED)=' "$old/.env"; echo "RECORDINGS_ENABLED=true"; echo "COMPOSE_FILE=$files"; } > .env)

echo "[2/4] Yangi hub yig'ilmoqda (5-15 daqiqa, eski hub ishlab turadi)"
root=$(cd ../.. && pwd)
git -C "$root" submodule update --init
cache=$root/infra/meshcentral/agent-cache
if [ ! -e "$cache/MeshService64.exe" ]; then
  pin() { git -C "$1" rev-parse HEAD:infra/meshcentral/upstream; }
  if [ -e "$old/../meshcentral/agent-cache/MeshService64.exe" ] && [ "$(pin "$old")" = "$(pin "$root")" ]; then
    mkdir -p "$cache" && cp -R "$old/../meshcentral/agent-cache/." "$cache/"
  else
    node "$root/infra/meshcentral/upstream/agents/check-releases.js" --output "$cache"
  fi
fi
docker compose build --quiet

echo "[3/4] Zaxira: $backup"
cp -Rp "$old/.env" "$old/secrets" "$backup/"
o stop api > /dev/null 2>&1
for db in netschool meshcentral; do
  o exec -T postgres pg_dump -U postgres -d "$db" > "$backup/$db.sql" && tail -5 "$backup/$db.sql" | grep -q 'dump complete' ||
    { o start api > /dev/null 2>&1; die "$db bazasining zaxirasi chiqmadi, eski hub qayta yoqildi"; }
done

echo "[4/4] Almashtirilmoqda"
origin=$(sed -n 's/^PUBLIC_ORIGIN=//p' .env)
back="Eski hubga qaytish: cd $old && docker compose up -d"
docker compose up -d || die "yangi hub ko'tarilmadi. $back"
i=0
until curl -fsS -m 5 --cacert secrets/hub-ca.pem --connect-to ::127.0.0.1: "$origin/api/v1/healthz" 2> /dev/null | grep -q '"db":"ok","mesh":"ok"'; do
  i=$((i + 1))
  [ "$i" -lt 60 ] || { docker compose ps -a; docker compose logs --tail 30 api api-migrate; die "yangi hub 3 daqiqada javob bermadi. $back"; }
  sleep 3
done
sql "select 'Kompyuterlar: '||count(*) from devices where retired_at is null"
echo "TAYYOR: yangi Go hub ishlayapti: $origin (login va parol o'sha-o'zi)"
echo "Ekran uzatish porti o'zgargan. Windows'da Administrator PowerShell'da bir marta:"
echo "  New-NetFirewallRule -DisplayName NetSchool-Media-UDP -Direction Inbound -Protocol UDP -LocalPort 7882-7897 -Action Allow"
