#!/usr/bin/env bash
# E01: jonli `netschool` loyihasiga tegmaydigan Compose. Ishlatilishi: nsmig-compose.sh <nsmig-nom> <compose argumentlari...>
# infra/compose lab nusxasiga (secrets/ va .env siz) har safar yangilanadi, CA va sirlar shu nusxada bir marta yaratiladi (~/.netschool/hub-ca.key ga tegilmaydi).
# NSMIG_DRY_RUN=1: faqat muhit va argv chiqariladi, hech narsa yaratilmaydi.
set -euo pipefail
project=${1:-}
if ! [[ $project =~ ^nsmig-[a-z0-9-]+$ ]]; then
  echo "nsmig-compose: loyiha nomi ^nsmig-[a-z0-9-]+\$ ga mos kelishi shart: '$project'" >&2
  exit 2
fi
shift
repo=$(cd "$(dirname "$0")/../.." && pwd)
lab=${NSMIG_LAB_DIR:-$HOME/.netschool/migration-lab}
dir=$lab/compose/$project
# Jonli hub 172.31.250.0/24 da: nsmig 172.30.<100..199>.0/24, nomdan olinadi (bir nom doim bir xil tarmoq).
octet=$((100 + $(printf %s "$project" | cksum | cut -d' ' -f1) % 100))
env_lines=(
  "NETSCHOOL_CA_DIR=$dir/ca"
  "NSMIG_REPO=$repo"
  "HUB_SUBNET=172.30.$octet.0/24"
  "HUB_DYNAMIC_RANGE=172.30.$octet.128/25"
  "API_IP=172.30.$octet.10"
)
argv=(docker compose -p "$project" --project-directory "$dir" -f "$dir/compose.yaml" -f "$dir/compose.nsmig.yaml" "$@")
if [ "${NSMIG_DRY_RUN:-}" = 1 ]; then
  printf '%s\n' "${env_lines[@]}"
  printf '%s\n' "${argv[*]}"
  exit 0
fi
mkdir -p "$dir"
# Har ishga tushirishda repo'dagi compose fayllari nusxaga yangilanadi (sirlar, .env va CA tegilmaydi).
tar -C "$repo/infra/compose" --exclude=./secrets --exclude=./.env --exclude=./test -cf - . | tar -C "$dir" -xf -
# init.sh bir marta: sirlar va lab CA shu katalogda.
[ -e "$dir/.env" ] || (cd "$dir" && NETSCHOOL_CA_DIR="$dir/ca" ./init.sh localhost)
cp "$repo/scripts/migration/compose.nsmig.yaml" "$dir/compose.nsmig.yaml"
export "${env_lines[@]}"
# .env dagi COMPOSE_FILE o'rniga aniq -f lar beriladi.
unset COMPOSE_FILE
exec "${argv[@]}"
